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
                plan(&[("a.jpg", "other")]),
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
                            .rewind("one", "w", "prepare", Some(json!({"runs":["r"]})))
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
            sort(store, "move", &[("a.txt", "work/note")])["text"],
            "Moved."
        );
        fs::write(root.join("a.txt"), "mine").unwrap();
        assert_eq!(undo(store)["skipped"], json!(["work/note", "a.txt"]));
        assert_eq!(fs::read(root.join("a.txt")).unwrap(), b"mine");
        assert_eq!(
            fs::read(root.join("work/note")).unwrap(),
            b"a whole document"
        );
    })
}
