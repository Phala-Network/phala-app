use super::*;

fn read(store: &Store, run: &str, path: &str) {
    let bytes = store
        .read(run, 0, UNTIL, |root, check| {
            root.read_checked(path, check, || {})
        })
        .unwrap();
    store
        .control(Action::Remember {
            run: run.into(),
            step: Uuid::new_v4().to_string(),
            result: json!({"text":"read"}),
            version: Some((format!("0/{path}"), hex::encode(Sha256::digest(&bytes)))),
        })
        .unwrap();
}

fn change(store: &Store, run: &str, step: &str, path: &str, before: &str, after: &str) -> Value {
    store
        .control(Action::Edit {
            run: run.into(),
            step: step.into(),
            input: json!({"folder":0,"path":path,"before":before,"after":after}),
            until: UNTIL,
            approved: true,
        })
        .unwrap()
}

fn finish(store: &Store, run: &str) {
    store.control(Action::Finish { run: run.into() }).unwrap();
}

/// As if the sheet had listed every step.
fn approved(store: &Store) -> Value {
    store
        .with(false, |_, p| {
            let mut heads = HashMap::new();
            let mut steps: HashMap<&str, Vec<Value>> = HashMap::new();
            for e in p.journal.entries.iter().rev().filter(|e| !e.undone) {
                let path = heads.entry(&e.identity).or_insert(&e.path);
                let action = if e.kind == journal::Kind::Made {
                    "trash"
                } else {
                    "back"
                };
                steps
                    .entry(&e.step)
                    .or_default()
                    .push(json!({"grant":e.grant,"path":path,"action":action}));
            }
            Ok(json!(steps))
        })
        .unwrap()
}

fn phase(store: &Store, phase: &str) -> Value {
    store
        .rewind(
            "one",
            "rewind",
            phase,
            Some(json!({
                "revision":12,"message":{"id":"first","text":"Please change this"},"parent":null,
                "draft":{"text":"Another question"},"runs":["r"],"approved":approved(store)
            })),
        )
        .unwrap()
}

#[test]
fn preserves_bytes_identity_permissions_and_the_original_branch() {
    with_store(|store, root| {
        for (i, (name, eol)) in [("day.md", "\r\n"), ("day.txt", "\r"), ("day.CSV", "\n")]
            .iter()
            .enumerate()
        {
            let file = root.join(name);
            let original = format!("\u{feff}Ñ,{eol}one{eol}two{eol}last");
            fs::write(&file, &original).unwrap();
            let before = fs::metadata(&file).unwrap().permissions();
            let identity = || files::identity(&Root::open(root).unwrap().file(name).unwrap().2);
            let old_id = identity();
            let step = i.to_string();
            assert_eq!(
                change(store, "r", "no-read", name, "one", "x")["error"],
                "refused"
            );
            read(store, "r", name);
            let result = change(store, "r", &step, name, "one\ntwo", "day\n三\nnew");
            assert_eq!(result["text"], "Changed.");
            assert_eq!(change(store, "r", &step, name, "one", "again"), result);
            assert!(identity() == old_id);
            assert_eq!(before, fs::metadata(&file).unwrap().permissions());
            let expected = format!("\u{feff}Ñ,{eol}day{eol}三{eol}new{eol}last");
            assert_eq!(store.card("one", "r", &step).unwrap(), expected.as_bytes());
            assert_eq!(
                change(store, "r", "stale", name, "last", "end")["error"],
                "refused"
            );
            read(store, "r", name);
            assert_eq!(
                change(store, "r", &format!("more{i}"), name, "new", "")["text"],
                "Changed."
            );
        }
        finish(store, "r");
        begin(store, root, "one", "another-version");
        create(store, "another-version", "another", text("other.md"));
        finish(store, "another-version");
        phase(store, "prepare");
        assert_eq!(phase(store, "files")["skipped"], json!([]));
        phase(store, "draft");
        phase(store, "done");
        assert_eq!(
            fs::read_to_string(root.join("day.md")).unwrap(),
            "\u{feff}Ñ,\r\none\r\ntwo\r\nlast"
        );
        assert_eq!(
            fs::read_to_string(root.join("day.txt")).unwrap(),
            "\u{feff}Ñ,\rone\rtwo\rlast"
        );
        assert_eq!(
            fs::read_to_string(root.join("day.CSV")).unwrap(),
            "\u{feff}Ñ,\none\ntwo\nlast"
        );
        assert!(root.join("other.md").exists());
        assert!(store.card("one", "r", "0").is_err());
    });
}

#[test]
fn refuses_ambiguous_unsupported_hidden_linked_and_read_only_files() {
    with_store(|store, root| {
        for (index, (path, bytes, old, new)) in [
            ("mixed.md", b"a\r\nb\n".as_slice(), "a", "b"),
            ("overlap.md", b"aaa", "aa", "b"),
            ("absent.md", b"one", "two", "three"),
            ("empty.txt", b"one", "", "x"),
            ("bad.txt", b"a\xff", "a", "b"),
            ("wide.txt", b"a\0", "a", "b"),
            ("a.docx", b"one", "one", "x"),
            ("a.xlsx", b"one", "one", "x"),
            ("a.pdf", b"one", "one", "x"),
            ("CLAUDE.md", b"do", "do", "now"),
            ("AGENTS.override.md", b"do", "do", "now"),
            ("claude.local.md", b"do", "do", "now"),
            ("copilot-instructions.md", b"do", "do", "now"),
            ("first.csv", b"1,old", "old", "\"=1+2\""),
            ("second.csv", b"1,old", "old", "x;\t＠SUM(1)"),
            ("third.csv", b"1,'=2", "'", ""),
            ("delimiter.csv", b"label|=1", "|", ","),
        ]
        .into_iter()
        .enumerate()
        {
            fs::write(root.join(path), bytes).unwrap();
            read(store, "r", path);
            assert_eq!(
                change(store, "r", &index.to_string(), path, old, new)["error"],
                "refused",
                "{path}"
            );
            assert_eq!(fs::read(root.join(path)).unwrap(), bytes);
        }
        let name = "safe.md";
        let file = root.join(name);
        fs::write(&file, "one").unwrap();
        read(store, "r", name);
        let initial = file.metadata().unwrap().permissions();
        let mut perms = initial.clone();
        perms.set_readonly(true);
        fs::set_permissions(&file, perms).unwrap();
        assert_eq!(
            change(store, "r", "read-only", name, "one", "two")["error"],
            "refused"
        );
        fs::set_permissions(&file, initial).unwrap();
        let outside = tempfile::tempdir().unwrap();
        let other = outside.path().join("other.md");
        fs::hard_link(&file, &other).unwrap();
        assert_eq!(
            change(store, "r", "hard", name, "one", "two")["error"],
            "refused"
        );
        #[cfg(unix)]
        {
            fs::remove_file(&file).unwrap();
            std::os::unix::fs::symlink(&other, &file).unwrap();
            assert_eq!(
                change(store, "r", "link", name, "one", "two")["error"],
                "refused"
            );
            std::os::unix::fs::symlink(outside.path(), root.join("out")).unwrap();
            assert_eq!(
                change(store, "r", "dir", "out/other.md", "one", "two")["error"],
                "refused"
            );
        }
        assert_eq!(fs::read(other).unwrap(), b"one");
    });
}

#[test]
fn two_chats_two_windows_and_an_editor() {
    with_store(|store, root| {
        let path = "a.md";
        let file = root.join(path);
        fs::write(&file, "one").unwrap();
        begin(store, root, "two", "r2");
        for run in ["r", "r2"] {
            read(store, run, path);
        }
        let barrier = std::sync::Barrier::new(2);
        let write = |run: &str| {
            let window = Store {
                account: store.account,
                values: store.values,
                handles: store.handles,
            };
            barrier.wait();
            change(&window, run, "s", path, "one", run)
        };
        std::thread::scope(|scope| {
            let a = scope.spawn(|| write("r"));
            let b = write("r2");
            let a = a.join().unwrap();
            assert_ne!(a["error"].is_null(), b["error"].is_null());
            assert_eq!(
                fs::read_to_string(&file).unwrap(),
                if a["error"].is_null() { "r" } else { "r2" }
            );
        });
        store
            .control(Action::Mode {
                chat: "one".into(),
                manual: Some(true),
            })
            .unwrap();
        read(store, "r", path);
        let input = json!({"folder":0,"path":path,"before":"r","after":"new"});
        assert!(store
            .edit("r", "manual", input.clone(), UNTIL, false, || {})
            .is_err());
        fs::write(&file, "r from someone else").unwrap();
        assert_eq!(
            store
                .edit("r", "manual", input, UNTIL, true, || {})
                .unwrap()["error"],
            "refused"
        );
        assert_eq!(fs::read(&file).unwrap(), b"r from someone else");
    });
}

#[test]
fn competing_save_after_the_backup_is_not_a_partial_write() {
    with_store(|store, root| {
        let path = root.join("notes.txt");
        fs::write(&path, "original").unwrap();
        read(store, "r", "notes.txt");
        let input = json!({"folder":0,"path":"notes.txt","before":"original","after":"new text"});
        let result = store
            .edit("r", "race", input, UNTIL, true, || {
                let other = fs::write(&path, "newginal");
                #[cfg(windows)]
                assert!(other.is_err());
                #[cfg(unix)]
                other.unwrap();
            })
            .unwrap();
        #[cfg(windows)]
        {
            assert!(result["error"].is_null());
            assert_eq!(fs::read(path).unwrap(), b"new text");
        }
        #[cfg(unix)]
        {
            assert_eq!(result["error"], "refused");
            assert_eq!(fs::read(path).unwrap(), b"newginal");
        }
    });
}

#[test]
fn preflight_skips_broken_chains_foreign_changes_and_replaced_files() {
    with_store(|store, root| {
        for path in ["foreign.md", "replacement.md", "chain.md"] {
            create(store, "r", path, text(path));
        }
        fs::write(root.join("foreign.md"), "other").unwrap();
        fs::rename(root.join("replacement.md"), root.join("moved.md")).unwrap();
        fs::write(root.join("replacement.md"), "a whole document").unwrap();
        fs::write(root.join("chain.md"), "someone changed it").unwrap();
        read(store, "r", "chain.md");
        assert_eq!(
            change(store, "r", "next", "chain.md", "changed", "edited")["text"],
            "Changed."
        );
        fs::write(root.join("plan.md"), "one").unwrap();
        read(store, "r", "plan.md");
        change(store, "r", "plan", "plan.md", "one", "two");
        create(store, "r", "mine", text("mine.md"));
        finish(store, "r");
        let found = store.preview("one", &[json!("r")]).unwrap();
        let of = |i: usize| {
            (
                found[i]["path"].as_str().unwrap(),
                &found[i]["created"],
                &found[i]["kept"],
            )
        };
        assert_eq!(of(0), ("mine.md", &json!(true), &json!(false)));
        assert_eq!(of(1), ("plan.md", &json!(false), &json!(false)));
        assert_eq!(of(2), ("chain.md", &json!(true), &json!(true)));
        assert_eq!(found[2]["steps"], json!(["next", "chain.md"]));
        assert_eq!(of(3), ("replacement.md", &json!(true), &json!(true)));
        assert_eq!(of(4), ("foreign.md", &json!(true), &json!(true)));
        assert_eq!(found.as_array().unwrap().len(), 5);
        assert_eq!(store.preview("two", &[json!("r")]).unwrap(), json!([]));
        assert_eq!(fs::read(root.join("plan.md")).unwrap(), b"two");
        assert!(store.original("one", "r", "plan", false).is_err());
        assert_eq!(store.original("one", "r", "plan", true).unwrap(), b"one");
        assert!(store.original("two", "r", "plan", true).is_err());
        phase(store, "prepare");
        assert!(store
            .control(Action::Begin {
                chat: "one".into(),
                run: "blocked".into(),
                folders: None,
                create: true,
                moving: false,
                edit: true
            })
            .is_err());
        let record = phase(store, "files");
        assert_eq!(
            record["skipped"],
            json!(["chain.md", "replacement.md", "foreign.md"])
        );
        assert_eq!(fs::read(root.join("plan.md")).unwrap(), b"one");
        assert!(!root.join("mine.md").exists());
        assert_eq!(
            fs::read(root.join("chain.md")).unwrap(),
            b"someone edited it"
        );
        assert_eq!(fs::read(root.join("foreign.md")).unwrap(), b"other");
        assert_eq!(
            fs::read(root.join("replacement.md")).unwrap(),
            b"a whole document"
        );
    });
}

#[cfg(target_os = "linux")]
#[test]
fn growth_on_a_full_disk_restores_the_original() {
    let Ok(dir) = std::env::var("CHAT_TEST_FULL_DISK") else {
        return;
    };
    let docs = tempfile::Builder::new()
        .prefix("edit")
        .tempdir_in(dir)
        .unwrap();
    let top = tempfile::tempdir().unwrap();
    let store = Store {
        account: "a",
        values: &sealed(top.path()),
        handles: &Mutex::default(),
    };
    begin(&store, docs.path(), "one", "r");
    let file = docs.path().join("a.txt");
    fs::write(&file, "original").unwrap();
    read(&store, "r", "a.txt");
    assert_eq!(
        change(&store, "r", "full", "a.txt", "original", &"x".repeat(32000))["error"],
        "refused"
    );
    assert_eq!(fs::read(file).unwrap(), b"original");
}

#[test]
fn crash_and_resume() {
    const OLD: &str = "first version here";
    const NEW: &str = "changed";
    if let Ok(top) = std::env::var("CHAT_TEST_EDIT_ROOT") {
        let top = Path::new(&top);
        let store = Store {
            account: "a",
            values: &open(top, &std::env::var("CHAT_TEST_MOCK_KEY").unwrap()),
            handles: &Mutex::default(),
        };
        if std::env::var_os("CHAT_TEST_REWIND").is_some() {
            for stage in ["prepare", "files", "draft", "done"] {
                phase(&store, stage);
            }
        } else {
            change(&store, "r", "change", "a.md", OLD, NEW);
        }
        panic!("did not abort")
    }
    for (rewind, stages) in [
        (
            false,
            &[
                "backup",
                "copies",
                "edit-intent",
                "compare",
                "prefix",
                "overwrite",
                "length",
                "sync",
                "verify",
                "edit-result",
                "foreign",
            ][..],
        ),
        (
            true,
            &[
                "prepare",
                "files",
                "undo-intent",
                "compare",
                "prefix",
                "overwrite",
                "length",
                "sync",
                "verify",
                "progress",
                "trash",
                "chat",
                "draft",
                "done",
            ][..],
        ),
    ] {
        for &stage in stages {
            let root = tempfile::Builder::new()
                .prefix("recovery")
                .tempdir()
                .unwrap();
            let top = root.path();
            let docs = top.join("docs");
            fs::create_dir(&docs).unwrap();
            let file = docs.join("a.md");
            fs::write(&file, OLD).unwrap();
            let key = hex::encode(Key::generate());
            {
                let store = Store {
                    account: "a",
                    values: &open(top, &key),
                    handles: &Mutex::default(),
                };
                begin(&store, &docs, "one", "r");
                if rewind {
                    create(&store, "r", "created", text("new.txt"));
                }
                read(&store, "r", "a.md");
                if rewind {
                    assert_eq!(
                        change(&store, "r", "change", "a.md", OLD, NEW)["text"],
                        "Changed."
                    );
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
                    "folder::tests::creation::editing::crash_and_resume",
                ])
                .env("CHAT_TEST_MOCK_KEY", &key)
                .env(
                    "CHAT_TEST_KILL",
                    if stage == "foreign" { "prefix" } else { stage },
                )
                .env("CHAT_TEST_EDIT_ROOT", top)
                .env("XDG_DATA_HOME", top.join("data"))
                .status()
                .unwrap();
            assert!(!status.success() && status.code() != Some(101), "{stage}");
            let store = Store {
                account: "a",
                values: &open(top, &key),
                handles: &Mutex::default(),
            };
            if stage == "foreign" {
                fs::write(&file, "another editor").unwrap();
            }
            let recovered = store.recovery().unwrap();
            if rewind {
                let mut record = recovered["rewinds"]["one"].clone();
                if stage != "done" {
                    assert_eq!(record["data"]["revision"], 12);
                    assert_eq!(record["data"]["draft"]["text"], "Another question");
                    if matches!(record["phase"].as_str(), Some("prepare" | "files")) {
                        record = phase(&store, "files");
                    }
                    assert_eq!(record["skipped"], json!([]), "{stage}");
                    if record["phase"] == "chat" {
                        phase(&store, "draft");
                    }
                    phase(&store, "done");
                }
                assert!(!docs.join("new.txt").exists(), "{stage}");
                assert_eq!(fs::read(&file).unwrap(), OLD.as_bytes(), "{stage}");
                assert_eq!(store.recovery().unwrap()["rewinds"], json!({}));
            } else {
                let answer = store.outcome("one", "r", "change").unwrap();
                let expected = match stage {
                    "length" | "sync" | "verify" | "edit-result" => NEW,
                    "foreign" => "another editor",
                    _ => OLD,
                };
                assert_eq!(fs::read_to_string(&file).unwrap(), expected, "{stage}");
                if matches!(stage, "backup" | "copies") {
                    assert!(answer.is_null());
                } else {
                    assert_eq!(answer["error"].is_null(), expected == NEW, "{stage}");
                    if stage == "foreign" {
                        assert_eq!(recovered["review"]["one"][0]["path"], "a.md");
                        assert!(answer["text"].as_str().unwrap().contains("Backup kept"));
                        assert_eq!(
                            store.original("one", "r", "change", false).unwrap(),
                            OLD.as_bytes()
                        );
                        assert!(store.original("two", "r", "change", false).is_err());
                    }
                    assert_eq!(change(&store, "r", "change", "a.md", OLD, NEW), answer);
                    assert_eq!(fs::read_to_string(&file).unwrap(), expected);
                }
            }
        }
    }
}

#[cfg(windows)]
#[test]
fn ntfs_aliases_cannot_hide_an_instruction_file_or_its_parent() {
    let docs = tempfile::Builder::new()
        .prefix("documents")
        .tempdir_in(std::env::var_os("LOCALAPPDATA").unwrap())
        .unwrap();
    let root = docs.path();
    let top = tempfile::tempdir().unwrap();
    let store = Store {
        account: "a",
        values: &sealed(top.path()),
        handles: &Mutex::default(),
    };
    begin(&store, root, "one", "r");
    fs::create_dir(root.join(".claude")).unwrap();
    for (part, suffix) in [(".claude", "/notes.md"), ("AGENTS.override.md", "")] {
        let target = root.join(format!("{part}{suffix}"));
        fs::write(&target, "original").unwrap();
        let short = Command::new("cmd.exe")
            .current_dir(root)
            .args(["/D", "/C", &format!("for %I in ({part}) do @echo %~snxI")])
            .output()
            .unwrap();
        assert!(short.status.success());
        let name = std::str::from_utf8(&short.stdout).unwrap().trim();
        assert!(!name.eq_ignore_ascii_case(part));
        let alias = format!("{name}{suffix}");
        read(&store, "r", &alias);
        assert_eq!(
            change(&store, "r", part, &alias, "original", "changed")["error"],
            "refused"
        );
        assert_eq!(fs::read(&target).unwrap(), b"original");
    }
}

#[cfg(feature = "folder-move")]
mod moving;
mod security;
