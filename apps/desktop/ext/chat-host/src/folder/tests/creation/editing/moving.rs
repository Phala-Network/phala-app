use super::*;

fn allow(store: &Store, run: &str) {
    let id = store
        .with(false, |_, p| Ok(p.grant(run, 0, UNTIL)?.id.clone()))
        .unwrap();
    store
        .control(Action::Upgrade {
            run: run.into(),
            folder: 0,
            id,
            scope: Scope::Move,
            until: UNTIL,
        })
        .unwrap();
}

fn plan(paths: &[(&str, &str)]) -> Value {
    json!({"folder":0,"moves":paths.iter().map(|(from,to)|json!({"from":from,"to":to})).collect::<Vec<_>>()})
}

fn review(store: &Store, run: &str, step: &str, input: &Value) -> Value {
    store
        .move_files(run, step, input.clone(), UNTIL, None, false)
        .unwrap()
}

fn apply(store: &Store, run: &str, step: &str, input: Value, review: Value) -> Value {
    let Some(expected) = review["expected"].as_str() else {
        return review;
    };
    store
        .move_files(run, step, input, UNTIL, Some(expected.into()), true)
        .unwrap()
}

fn sort(store: &Store, step: &str, paths: &[(&str, &str)]) -> Value {
    let input = plan(paths);
    let reviewed = review(store, "r", step, &input);
    apply(store, "r", step, input, reviewed)
}

fn undo(store: &Store) -> Value {
    finish(store, "r");
    phase(store, "prepare");
    phase(store, "files")
}

#[test]
fn earlier_grant_needs_consent_and_approval_binds_the_same_file_and_plan() {
    with_store(|store, root| {
        let a = root.join("a.jpg");
        fs::write(&a, [0, 255]).unwrap();
        let input = plan(&[("a.jpg", "Photos/A.jpg")]);
        let checked = review(store, "r", "s", &input);
        assert!(checked["expected"].is_string());
        assert_eq!(
            apply(store, "r", "s", input.clone(), checked.clone())["error"],
            "refused"
        );
        assert!(!root.join("Photos").exists());
        allow(store, "r");
        assert_eq!(
            apply(
                store,
                "r",
                "s",
                plan(&[("a.jpg", "other.jpg")]),
                checked.clone()
            )["error"],
            "refused"
        );
        fs::rename(&a, root.join("old")).unwrap();
        fs::write(&a, [0, 255]).unwrap();
        assert_eq!(apply(store, "r", "s", input, checked)["error"], "refused");
        assert!(a.exists());
        assert!(!root.join("Photos").exists());
        let list = store
            .control(Action::List {
                run: "r".into(),
                folder: 0,
                path: String::new(),
                search: None,
                until: UNTIL,
            })
            .unwrap();
        assert!(list["paths"].as_array().unwrap().contains(&json!("a.jpg")));
        assert!(Root::open(root).unwrap().read("a.jpg", || {}).is_err());
    })
}

#[test]
fn no_overwrites_unsafe_sources_targets_or_directory_moves() {
    with_store(|store, root| {
        allow(store, "r");
        fs::write(root.join("mine"), "mine").unwrap();
        fs::write(root.join("taken"), "theirs").unwrap();
        fs::create_dir(root.join("directory")).unwrap();
        for name in [
            ".hidden",
            "AGENTS.md",
            "ClAuDe.LoCaL.md",
            "SKILL.md",
            "GEMINI.md",
        ] {
            fs::write(root.join(name), "secret").unwrap();
            assert_eq!(sort(store, "s", &[(name, "other")])["error"], "refused");
        }
        for to in [
            "taken",
            "../out",
            "/out",
            "a/../../out",
            "C:/file",
            "a\\b",
            "CON.txt",
            "new/AGENTS.override.md",
            "new/CLAUDE.md",
            "Tool.app/go",
            "new/.hidden/go",
            "a\u{202e}b",
        ] {
            assert_eq!(
                sort(store, "s", &[("mine", to)])["error"],
                "refused",
                "{to}"
            );
        }
        assert_eq!(
            sort(store, "s", &[("directory", "other")])["error"],
            "refused"
        );
        for second in [("taken", "a"), ("mine", "b"), ("missing", "x")] {
            assert_eq!(
                sort(store, "s", &[("mine", "a"), second])["error"],
                "refused"
            );
        }
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(root, root.join("alias")).unwrap();
            assert_eq!(
                sort(store, "s", &[("mine", "alias/out")])["error"],
                "refused"
            );
            assert_eq!(
                sort(store, "s", &[("alias/mine", "out")])["error"],
                "refused"
            );
        }
        fs::hard_link(root.join("mine"), root.join("link")).unwrap();
        assert_eq!(sort(store, "s", &[("link", "out")])["error"], "refused");
        assert_eq!(fs::read(root.join("mine")).unwrap(), b"mine");
        assert_eq!(fs::read(root.join("taken")).unwrap(), b"theirs");
        assert!(!root.join("new").exists());
    })
}

#[test]
fn case_only_and_unicode_names_follow_the_volume_without_replacing() {
    with_store(|store, root| {
        allow(store, "r");
        fs::write(root.join("photo.JPG"), "a").unwrap();
        fs::write(root.join("café"), "b").unwrap();
        fs::write(root.join("other"), "c").unwrap();
        let decomposed = "cafe\u{301}";
        let same = root.join(decomposed).exists();
        assert_eq!(
            sort(store, "case", &[("photo.JPG", "Photo.jpg")])["text"],
            "Moved."
        );
        let spelling = |name: &str| {
            fs::read_dir(root)
                .unwrap()
                .any(|e| e.unwrap().file_name() == name)
        };
        assert!(spelling("Photo.jpg"));
        assert_eq!(
            sort(store, "unicode", &[("other", decomposed)])["error"].is_null(),
            !same
        );
        assert_eq!(fs::read(root.join("café")).unwrap(), b"b");
        assert_eq!(undo(store)["skipped"], json!([]));
        assert!(spelling("photo.JPG"));
        assert_eq!(fs::read(root.join("other")).unwrap(), b"c");
    })
}

#[test]
fn edits_and_moves_rewind_as_one_chain_or_stay_together() {
    for conflict in [false, true] {
        with_store(|store, root| {
            allow(store, "r");
            let a = root.join("a.md");
            let b = root.join("notes/b.md");
            fs::write(&a, "first").unwrap();
            read(store, "r", "a.md");
            assert_eq!(
                change(store, "r", "1", "a.md", "first", "second")["text"],
                "Changed."
            );
            assert_eq!(
                sort(store, "2", &[("a.md", "notes/b.md")])["text"],
                "Moved."
            );
            read(store, "r", "notes/b.md");
            assert_eq!(
                change(store, "r", "3", "notes/b.md", "second", "third")["text"],
                "Changed."
            );
            if conflict {
                fs::write(&a, "unrelated").unwrap()
            }
            let preview = store.preview("one", &[json!("r")]).unwrap();
            assert_eq!(preview[0]["restore"], "a.md");
            assert_eq!(preview[0]["kept"], conflict);
            let result = undo(store);
            if conflict {
                assert_eq!(result["skipped"], json!(["notes/b.md", "a.md"]));
                assert_eq!(fs::read(a).unwrap(), b"unrelated");
                assert_eq!(fs::read(b).unwrap(), b"third");
            } else {
                assert_eq!(result["skipped"], json!([]));
                assert_eq!(fs::read(a).unwrap(), b"first");
                assert!(!root.join("notes").exists());
            }
        })
    }
}

#[test]
fn a_foreign_change_move_or_replacement_is_named_without_waiting() {
    with_store(|store, root| {
        allow(store, "r");
        for name in ["a", "b", "c", "d"] {
            fs::write(root.join(name), name).unwrap()
        }
        assert_eq!(
            sort(
                store,
                "s",
                &[
                    ("a", "sub/a"),
                    ("b", "sub/b"),
                    ("c", "sub/c"),
                    ("d", "sub/d")
                ]
            )["text"],
            "Moved."
        );
        fs::write(root.join("sub/a"), "edited").unwrap();
        fs::rename(root.join("sub/b"), root.join("elsewhere")).unwrap();
        fs::rename(root.join("sub/c"), root.join("old")).unwrap();
        fs::write(root.join("sub/c"), "c").unwrap();
        fs::remove_file(root.join("sub/d")).unwrap();
        let result = undo(store);
        assert_eq!(result["phase"], "chat");
        assert_eq!(
            result["skipped"],
            json!(["sub/d", "sub/c", "sub/b", "sub/a"])
        );
        assert_eq!(fs::read(root.join("sub/a")).unwrap(), b"edited");
        assert_eq!(fs::read(root.join("sub/c")).unwrap(), b"c");
        assert!(!root.join("b").exists());
    });
}

#[test]
fn only_our_empty_directories_disappear() {
    with_store(|store, root| {
        allow(store, "r");
        for name in ["a", "b", "c"] {
            fs::write(root.join(name), name).unwrap()
        }
        fs::create_dir(root.join("existing")).unwrap();
        assert_eq!(
            sort(
                store,
                "s",
                &[
                    ("a", "existing/inner/a"),
                    ("b", "files/b"),
                    ("c", "replace/c")
                ]
            )["text"],
            "Moved."
        );
        fs::write(root.join("files/foreign"), "stay").unwrap();
        fs::rename(root.join("replace"), root.join("old")).unwrap();
        fs::create_dir(root.join("replace")).unwrap();
        fs::rename(root.join("old/c"), root.join("replace/c")).unwrap();
        assert_eq!(undo(store)["skipped"], json!([]));
        assert!(root.join("existing").is_dir());
        assert!(!root.join("existing/inner").exists());
        assert!(root.join("replace").is_dir());
        assert_eq!(fs::read(root.join("files/foreign")).unwrap(), b"stay");
    });
}

#[test]
fn two_chats_one_file_one_winner() {
    with_store(|store, root| {
        fs::write(root.join("a"), "a").unwrap();
        begin(store, root, "two", "other");
        allow(store, "r");
        let a = plan(&[("a", "one")]);
        let b = plan(&[("a", "two")]);
        let first = review(store, "r", "1", &a);
        let second = review(store, "other", "2", &b);
        let result = std::thread::scope(|scope| {
            let one = scope.spawn(|| apply(store, "r", "1", a, first));
            let two = apply(store, "other", "2", b, second);
            [one.join().unwrap(), two]
        });
        assert_eq!(result.iter().filter(|r| r["text"] == "Moved.").count(), 1);
        assert_ne!(root.join("one").exists(), root.join("two").exists());
        assert!(!root.join("a").exists());
    });
}

#[test]
fn the_reply_limit_counts_files_across_plans() {
    with_store(|store, root| {
        allow(store, "r");
        for i in 0..33 {
            let name = format!("{i}");
            fs::write(root.join(&name), "a").unwrap();
            let result = sort(store, &name, &[(&name, &format!("out/{name}"))]);
            assert_eq!(result["text"] == "Moved.", i < 32);
        }
        assert!(root.join("32").exists());
    });
}

#[cfg(target_os = "linux")]
#[test]
fn a_different_drive_under_the_chosen_folder() {
    let Some(mount) = std::env::var_os("CHAT_TEST_MOVE_MOUNT") else {
        return;
    };
    let mount = Path::new(&mount);
    let root = mount.parent().unwrap();
    let other = tempfile::Builder::new()
        .prefix("file")
        .tempfile_in(mount)
        .unwrap();
    let local = tempfile::Builder::new()
        .prefix("file")
        .tempfile_in(root)
        .unwrap();
    use std::os::unix::fs::MetadataExt;
    assert_ne!(
        other.as_file().metadata().unwrap().dev(),
        local.as_file().metadata().unwrap().dev()
    );
    let name = |p: &Path| p.strip_prefix(root).unwrap().to_str().unwrap().to_owned();
    with_store(|store, _| {
        finish(store, "r");
        begin(store, root, "other", "r");
        allow(store, "r");
        assert_eq!(
            sort(store, "s", &[(&name(other.path()), "local")])["error"],
            "refused"
        );
        assert_eq!(
            sort(store, "s", &[(&name(local.path()), "mount/target")])["error"],
            "refused"
        );
    })
}

#[test]
fn abort_each_move_and_undo() {
    let paths = [("a", "first/a"), ("b", "second/b")];
    if let Ok(dir) = std::env::var("CHAT_TEST_MOVE_ROOT") {
        let store = Store {
            account: "a",
            values: &open(
                Path::new(&dir),
                &std::env::var("CHAT_TEST_MOCK_KEY").unwrap(),
            ),
            handles: &Mutex::default(),
        };
        if std::env::var_os("CHAT_TEST_REWIND").is_some() {
            for stage in ["prepare", "files", "draft", "done"] {
                phase(&store, stage);
            }
        } else {
            sort(&store, "s", &paths);
        }
        panic!("abort point missed");
    }
    for (rewind, stages) in [
        (
            false,
            &[
                ("move-intent", 1),
                ("mkdir", 2),
                ("move-ready", 2),
                ("renamed", 2),
                ("move-result", 1),
            ][..],
        ),
        (
            true,
            &[
                ("prepare", 1),
                ("files", 1),
                ("undo-intent", 2),
                ("renamed", 2),
                ("removed-empty", 2),
                ("progress", 2),
                ("chat", 1),
                ("draft", 1),
                ("done", 1),
            ][..],
        ),
    ] {
        for &(stage, visits) in stages {
            for visit in 1..=visits {
                let top = tempfile::Builder::new()
                    .prefix("test-move")
                    .tempdir()
                    .unwrap();
                let root = top.path().join("docs");
                fs::create_dir(&root).unwrap();
                for (name, _) in paths {
                    fs::write(root.join(name), name).unwrap()
                }
                let key = hex::encode(Key::generate());
                {
                    let store = Store {
                        account: "a",
                        values: &open(top.path(), &key),
                        handles: &Mutex::default(),
                    };
                    begin(&store, &root, "one", "r");
                    allow(&store, "r");
                    if rewind {
                        assert_eq!(sort(&store, "s", &paths)["text"], "Moved.");
                        finish(&store, "r");
                    }
                }
                let mut child = Command::new(std::env::current_exe().unwrap());
                if rewind {
                    child.env("CHAT_TEST_REWIND", "1");
                }
                let status = child
                    .args([
                        "--exact",
                        "folder::tests::creation::editing::moving::abort_each_move_and_undo",
                    ])
                    .env("CHAT_TEST_MOVE_ROOT", top.path())
                    .env("CHAT_TEST_MOCK_KEY", &key)
                    .env("CHAT_TEST_KILL", stage)
                    .env("CHAT_TEST_VISIT", visit.to_string())
                    .status()
                    .unwrap();
                assert!(
                    !status.success() && status.code() != Some(101),
                    "{stage} {visit}"
                );
                let store = Store {
                    account: "a",
                    values: &open(top.path(), &key),
                    handles: &Mutex::default(),
                };
                let away = top.path().join("away");
                if stage == "renamed" {
                    fs::rename(&root, &away).unwrap();
                    if rewind {
                        assert_eq!(phase(&store, "files")["phase"], "paused");
                    } else {
                        assert!(store.recovery().unwrap()["waiting"]["one"].is_array());
                        finish(&store, "r");
                        assert!(store
                            .rewind(
                                "one",
                                "w",
                                "prepare",
                                Some(json!({"runs":["r"],"approved":approved(&store)}))
                            )
                            .is_err());
                    }
                    fs::rename(&away, &root).unwrap();
                }
                let before = root.join("second/b").exists();
                let state = store.recovery().unwrap();
                if rewind {
                    if matches!(
                        state["rewinds"]["one"]["phase"].as_str(),
                        Some("prepare" | "files" | "paused")
                    ) {
                        assert_eq!(phase(&store, "files")["phase"], "chat");
                    }
                } else {
                    assert_eq!(root.join("second/b").exists(), before);
                    let replay = store.outcome("one", "r", "s").unwrap();
                    assert_eq!(replay["error"].is_null(), before);
                    assert_eq!(undo(&store)["skipped"], json!([]));
                }
                for (name, _) in paths {
                    assert_eq!(
                        fs::read(root.join(name)).unwrap(),
                        name.as_bytes(),
                        "{stage} {visit}"
                    )
                }
                assert!(!root.join("first").exists() && !root.join("second").exists());
            }
        }
    }
}

#[test]
fn a_save_between_a_move_and_edit_breaks_the_chain() {
    with_store(|store, root| {
        allow(store, "r");
        fs::write(root.join("a.txt"), "one").unwrap();
        assert_eq!(sort(store, "move", &[("a.txt", "b.txt")])["text"], "Moved.");
        fs::write(root.join("b.txt"), "foreign").unwrap();
        read(store, "r", "b.txt");
        assert_eq!(
            change(store, "r", "edit", "b.txt", "foreign", "three")["text"],
            "Changed."
        );
        assert_eq!(undo(store)["skipped"], json!(["b.txt"]));
        assert_eq!(fs::read(root.join("b.txt")).unwrap(), b"three");
    })
}

#[test]
fn another_file_at_the_old_name_protects_the_whole_creation_chain() {
    with_store(|store, root| {
        allow(store, "r");
        assert_eq!(
            create(store, "r", "made", text("a.txt"))["text"],
            "Created."
        );
        assert_eq!(
            sort(store, "move", &[("a.txt", "work/note.txt")])["text"],
            "Moved."
        );
        fs::write(root.join("a.txt"), "mine").unwrap();
        assert_eq!(undo(store)["skipped"], json!(["work/note.txt", "a.txt"]));
        assert_eq!(fs::read(root.join("a.txt")).unwrap(), b"mine");
        assert_eq!(
            fs::read(root.join("work/note.txt")).unwrap(),
            b"a whole document"
        );
    })
}

#[test]
fn endings_cannot_change_in_either_direction() {
    with_store(|store, root| {
        allow(store, "r");
        for (from, to) in [
            ("server.pem", "server.txt"),
            ("run.txt", "run.bat"),
            ("main.py", "main"),
            ("plain", "plain.md"),
        ] {
            fs::write(root.join(from), "mine").unwrap();
            assert_eq!(sort(store, "bad", &[(from, to)])["error"], "refused");
        }
        assert_eq!(
            sort(store, "ok", &[("run.txt", "other.TXT")])["text"],
            "Moved."
        );
        // Simulate an older receipt that was allowed to change the ending.
        store
            .with(true, |_, p| {
                let journal::Kind::Moved { from, .. } = &mut p.journal.entries[0].kind else {
                    panic!()
                };
                *from = "other.bat".into();
                Ok(())
            })
            .unwrap();
        assert_eq!(undo(store)["skipped"], json!(["other.TXT"]));
        assert!(root.join("other.TXT").exists());
    });
}

#[test]
fn reused_name_and_rewind_keep_both_identities() {
    with_store(|store, root| {
        allow(store, "r");
        fs::write(root.join("A"), "a").unwrap();
        fs::write(root.join("C"), "c").unwrap();
        #[cfg(windows)]
        {
            use std::os::windows::fs::FileTimesExt;
            let old = fs::FileTimes::new()
                .set_created(SystemTime::now() - std::time::Duration::from_secs(3600));
            fs::File::options()
                .write(true)
                .open(root.join("A"))
                .unwrap()
                .set_times(old)
                .unwrap();
        }
        assert_eq!(sort(store, "1", &[("A", "B")])["text"], "Moved.");
        assert_eq!(sort(store, "2", &[("C", "A")])["text"], "Moved.");
        let preview = store.preview("one", &[json!("r")]).unwrap();
        assert_eq!(undo(store)["skipped"], json!([]));
        assert_eq!(fs::read(root.join("A")).unwrap(), b"a");
        assert_eq!(fs::read(root.join("C")).unwrap(), b"c");
        assert_eq!(preview[1]["kept"], false);
    });
}

#[cfg(any(windows, target_os = "macos"))]
#[test]
fn hidden_marks_on_files_and_ancestors_are_respected() {
    with_store(|store, root| {
        allow(store, "r");
        fs::create_dir_all(root.join("hidden/sub")).unwrap();
        for name in ["visible", "secret", "hidden/sub/file"] {
            fs::write(root.join(name), "mine").unwrap();
        }
        for name in ["hidden", "secret"] {
            #[cfg(windows)]
            let args = ["attrib", "+H"];
            #[cfg(target_os = "macos")]
            let args = ["chflags", "hidden"];
            assert!(Command::new(args[0])
                .arg(args[1])
                .arg(root.join(name))
                .status()
                .unwrap()
                .success());
        }
        let list = Root::open(root).unwrap().list("", None, true).unwrap();
        assert_eq!(list.paths, ["visible"]);
        for pair in [
            ("secret", "out"),
            ("hidden/sub/file", "out"),
            ("visible", "hidden/sub/out"),
        ] {
            assert_eq!(sort(store, "s", &[pair])["error"], "refused");
        }
    });
}

#[cfg(target_os = "macos")]
#[test]
fn finder_packages_are_opaque() {
    with_store(|store, root| {
        allow(store, "r");
        fs::create_dir_all(root.join("Document.rtfd/media")).unwrap();
        fs::write(root.join("Document.rtfd/media/photo"), "a").unwrap();
        fs::write(root.join("plain"), "b").unwrap();
        assert_eq!(
            Root::open(root)
                .unwrap()
                .list("", None, true)
                .unwrap()
                .paths,
            ["plain"]
        );
        for pair in [
            ("Document.rtfd/media/photo", "out"),
            ("plain", "Document.rtfd/media/new"),
        ] {
            assert_eq!(sort(store, "s", &[pair])["error"], "refused");
        }
    });
}

#[test]
fn swapped_names_rewind_through_the_recorded_free_name() {
    with_store(|store, root| {
        allow(store, "r");
        for name in ["A", "B"] {
            fs::write(root.join(name), name).unwrap();
        }
        for (i, pair) in [("A", "T"), ("B", "A"), ("T", "B")].into_iter().enumerate() {
            assert_eq!(sort(store, &i.to_string(), &[pair])["text"], "Moved.");
        }
        assert_eq!(undo(store)["skipped"], json!([]));
        for name in ["A", "B"] {
            assert_eq!(fs::read(root.join(name)).unwrap(), name.as_bytes());
        }
        assert!(!root.join("T").exists());
    });
}

#[test]
fn empty_mountpoint_waits_for_the_original_drive() {
    with_store(|store, root| {
        allow(store, "r");
        fs::write(root.join("a"), "a").unwrap();
        assert_eq!(sort(store, "s", &[("a", "b")])["text"], "Moved.");
        finish(store, "r");
        phase(store, "prepare");
        let away = root.with_extension("offline");
        fs::rename(root, &away).unwrap();
        fs::create_dir(root).unwrap();
        let first = phase(store, "files");
        fs::remove_dir(root).unwrap();
        fs::rename(&away, root).unwrap();
        assert_eq!(first["paused"], json!(["b"]));
        assert_eq!(phase(store, "files")["skipped"], json!([]));
        assert_eq!(fs::read(root.join("a")).unwrap(), b"a");
    });
}

#[cfg(unix)]
#[test]
fn locked_large_file_and_its_dependent_wait_together() {
    use std::os::unix::fs::PermissionsExt;
    with_store(|store, root| {
        allow(store, "r");
        let dir = root.join("c");
        fs::create_dir(&dir).unwrap();
        fs::write(root.join("A"), "a").unwrap();
        fs::File::create(dir.join("film"))
            .unwrap()
            .set_len(11 << 20)
            .unwrap();
        assert_eq!(sort(store, "1", &[("A", "B")])["text"], "Moved.");
        assert_eq!(sort(store, "2", &[("c/film", "A")])["text"], "Moved.");
        finish(store, "r");
        phase(store, "prepare");
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o555)).unwrap();
        if fs::File::create(dir.join("probe")).is_ok() {
            return; // root can write through the lock
        }
        let first = phase(store, "files");
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(first["paused"], json!(["B", "A"]));
        assert_eq!(phase(store, "files")["skipped"], json!([]));
        assert!(dir.join("film").exists());
        assert_eq!(fs::read(root.join("A")).unwrap(), b"a");
    });
}

#[cfg(target_os = "linux")]
#[test]
fn casefold_alias_is_not_a_verified_rename() {
    let Some(base) = std::env::var_os("CHAT_TEST_CASEFOLD") else {
        return;
    };
    let base = Path::new(&base);
    with_store(|store, _| {
        finish(store, "r");
        begin(store, base, "two", "r");
        allow(store, "r");
        fs::write(base.join("photo.JPG"), "p").unwrap();
        assert!(base.join("PHOTO.jpg").exists());
        let result = sort(store, "s", &[("photo.JPG", "Photo.jpg")]);
        let actual = fs::read_dir(base)
            .unwrap()
            .next()
            .unwrap()
            .unwrap()
            .file_name();
        assert_eq!(result["text"] == "Moved.", actual == "Photo.jpg");
        fs::create_dir(base.join("Album")).unwrap();
        fs::write(base.join("Album/photo"), "p").unwrap();
        assert_eq!(
            sort(store, "alias", &[("Album/photo", "album/photo")])["error"],
            "refused"
        );
    });
}

#[test]
fn screenshot_spaces_omissions_and_numbered_refusals() {
    with_store(|store, root| {
        allow(store, "r");
        let shot = "Screenshot at 9.41\u{202f}AM.png";
        for name in [shot, "9\u{a0}PM.png", "bad\u{202e}.png"] {
            fs::write(root.join(name), "p").unwrap();
        }
        let list = store
            .control(Action::List {
                run: "r".into(),
                folder: 0,
                path: String::new(),
                search: None,
                until: UNTIL,
            })
            .unwrap();
        assert_eq!(list["paths"], json!(["9\u{a0}PM.png", shot]));
        assert_eq!(list["omitted"], 1);
        let refused = sort(
            store,
            "bad",
            &[(shot, "day.png"), ("bad\u{202e}.png", "night.png")],
        );
        assert!(refused["text"].as_str().unwrap().contains("pair 2"));
        assert_eq!(
            sort(store, "ok", &[(shot, "shots/day.png")])["text"],
            "Moved."
        );
    });
}

#[test]
fn interrupted_plan_never_claims_an_unattempted_rename() {
    with_store(|store, root| {
        allow(store, "r");
        for name in ["a", "b", "c"] {
            fs::write(root.join(name), name).unwrap();
        }
        // The second pair cannot create its parent after the first rename.
        let result = sort(store, "s", &[("a", "x"), ("b", "x/b"), ("c", "z")]);
        assert_eq!(result["error"], "refused");
        // Lose the result before recovery. Another program made the third
        // rename, and moved the second source somewhere else.
        store
            .with(true, |_, p| {
                for e in &mut p.journal.entries {
                    e.result = None;
                    e.undone = false;
                }
                Ok(())
            })
            .unwrap();
        fs::rename(root.join("c"), root.join("z")).unwrap();
        fs::rename(root.join("b"), root.join("elsewhere")).unwrap();
        store.recovery().unwrap();
        let preview = store.preview("one", &[json!("r")]).unwrap();
        assert_eq!(preview[0]["moves"], json!([["s", "x"]]));
        assert!(preview
            .as_array()
            .unwrap()
            .iter()
            .any(|e| e["path"] == "z" && e["untouched"] == true));
        assert_eq!(undo(store)["skipped"], json!([]));
        assert_eq!(fs::read(root.join("a")).unwrap(), b"a");
        assert_eq!(fs::read(root.join("z")).unwrap(), b"c");
    });
}

#[test]
fn changed_swap_never_leaves_the_other_file_at_the_temporary_name() {
    with_store(|store, root| {
        allow(store, "r");
        fs::write(root.join("A"), "a").unwrap();
        fs::write(root.join("B"), "b").unwrap();
        for (i, pair) in [("A", "T"), ("B", "A"), ("T", "B")].into_iter().enumerate() {
            assert_eq!(sort(store, &i.to_string(), &[pair])["text"], "Moved.");
        }
        fs::write(root.join("A"), "changed").unwrap();
        let preview = store.preview("one", &[json!("r")]).unwrap();
        assert_eq!(undo(store)["phase"], "chat");
        assert!(!root.join("T").exists());
        assert_eq!(fs::read(root.join("A")).unwrap(), b"changed");
        assert_eq!(fs::read(root.join("B")).unwrap(), b"a");
        assert_eq!(preview.as_array().unwrap().len(), 2);
        assert!(preview
            .as_array()
            .unwrap()
            .iter()
            .all(|f| f["kept"] == true));
    });
}

#[test]
fn changed_occupant_blocks_every_dependent_in_the_preview_and_rewind() {
    for extra in [false, true] {
        with_store(|store, root| {
            allow(store, "r");
            fs::write(root.join("A"), "a").unwrap();
            fs::write(root.join("C"), "c").unwrap();
            assert_eq!(sort(store, "1", &[("A", "B")])["text"], "Moved.");
            assert_eq!(sort(store, "2", &[("C", "A")])["text"], "Moved.");
            if extra {
                fs::write(root.join("D"), "d").unwrap();
                assert_eq!(sort(store, "3", &[("D", "C")])["text"], "Moved.");
            }
            fs::write(root.join(if extra { "C" } else { "A" }), "changed").unwrap();
            let preview = store.preview("one", &[json!("r")]).unwrap();
            let count = if extra { 3 } else { 2 };
            assert_eq!(undo(store)["skipped"].as_array().unwrap().len(), count);
            assert_eq!(fs::read(root.join("B")).unwrap(), b"a");
            assert_eq!(preview.as_array().unwrap().len(), count);
            assert!(preview
                .as_array()
                .unwrap()
                .iter()
                .all(|f| f["kept"] == true));
        });
    }
}

#[test]
fn move_permission_keeps_previously_listed_documents_and_folders() {
    with_store(|store, root| {
        fs::create_dir(root.join("✈️ Trips")).unwrap();
        for name in [
            "❤️ list.md",
            "AGENTS.md",
            "requirements.txt",
            "✈️ Trips/day.md",
            "a.png",
            "❤️ photo.jpg",
        ] {
            fs::write(root.join(name), "x").unwrap();
        }
        let list = |path: &str| {
            store
                .control(Action::List {
                    run: "r".into(),
                    folder: 0,
                    path: path.into(),
                    search: None,
                    until: UNTIL,
                })
                .unwrap()
        };
        let before = list("");
        let nested = list("✈️ Trips");
        assert_eq!(before["paths"].as_array().unwrap().len(), 4);
        allow(store, "r");
        let after = list("");
        for name in before["paths"].as_array().unwrap() {
            assert!(after["paths"].as_array().unwrap().contains(name), "{name}");
        }
        assert_eq!(list("✈️ Trips")["paths"], nested["paths"]);
        assert!(after["paths"].as_array().unwrap().contains(&json!("a.png")));
        assert_eq!(after["omitted"], 1);
        assert_eq!(
            sort(store, "s", &[("AGENTS.md", "other.md")])["error"],
            "refused"
        );
        for i in 0..150 {
            fs::write(root.join(format!("{i}.jpg")), "p").unwrap();
        }
        let crowded = list("");
        assert_eq!(crowded["truncated"], true);
        assert_eq!(
            &crowded["paths"].as_array().unwrap()[..4],
            before["paths"].as_array().unwrap()
        );
    });
}

#[test]
fn a_missing_edited_move_still_offers_the_original() {
    with_store(|store, root| {
        allow(store, "r");
        fs::write(root.join("a.md"), "first").unwrap();
        assert_eq!(sort(store, "move", &[("a.md", "b.md")])["text"], "Moved.");
        read(store, "r", "b.md");
        assert_eq!(
            change(store, "r", "edit", "b.md", "first", "second")["text"],
            "Changed."
        );
        fs::remove_file(root.join("b.md")).unwrap();
        assert_eq!(undo(store)["phase"], "chat");
        assert_eq!(store.original("one", "r", "edit", false).unwrap(), b"first");
        assert!(!root.join("a.md").exists());
    });
}

#[test]
fn approving_one_file_in_a_move_step_never_restores_its_sibling() {
    with_store(|store, root| {
        allow(store, "r");
        fs::write(root.join("A"), "a").unwrap();
        fs::write(root.join("B"), "b").unwrap();
        assert_eq!(
            sort(store, "both", &[("A", "X"), ("B", "Y")])["text"],
            "Moved."
        );
        finish(store, "r");
        let preview = store.preview("one", &[json!("r")]).unwrap();
        let x = preview
            .as_array()
            .unwrap()
            .iter()
            .find(|f| f["path"] == "X")
            .unwrap();
        let data = json!({"runs":["r"], "approved":{"both":[{"grant":x["grant"],"path":"X","action":"back"}]}});
        store
            .rewind("one", "rewind", "prepare", Some(data))
            .unwrap();
        assert_eq!(phase(store, "files")["skipped"], json!(["Y"]));
        assert_eq!(fs::read(root.join("A")).unwrap(), b"a");
        assert_eq!(fs::read(root.join("Y")).unwrap(), b"b");
        assert!(!root.join("B").exists());
        assert!(!root.join("X").exists());
    });
}
