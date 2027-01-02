use super::*;
use keyring_core::api::CredentialStoreApi;
use std::{path::Path, process::Command};

#[cfg(feature = "folder-edit")]
mod editing;

const UNTIL: u64 = 4_000_000_000_000;
fn begin(store: &Store, root: &Path, chat: &str, run: &str) {
    let picked = store
        .handles
        .lock()
        .unwrap()
        .choose("a".into(), root.into())
        .unwrap();
    let id = picked["id"].as_str().unwrap().to_owned();
    store
        .control(Action::Allow {
            scope: if cfg!(feature = "folder-edit") {
                Scope::Change
            } else {
                Scope::Create
            },
            id,
            chat: chat.into(),
        })
        .unwrap();
    store
        .control(Action::Begin {
            chat: chat.into(),
            run: run.into(),
            folders: None,
            create: true,
            moving: cfg!(feature = "folder-move"),
            edit: cfg!(feature = "folder-edit"),
        })
        .unwrap();
}
fn text(path: &str) -> Value {
    json!({"folder":0,"path":path,"content":"a whole document"})
}
fn create(store: &Store, run: &str, step: &str, input: Value) -> Value {
    store
        .control(Action::Create {
            run: run.into(),
            step: step.into(),
            input,
            until: UNTIL,
            approved: false,
        })
        .unwrap()
}
fn with_store(work: impl FnOnce(&Store, &Path)) {
    let top = tempfile::tempdir().unwrap();
    let documents = tempfile::Builder::new()
        .prefix("documents")
        .tempdir()
        .unwrap();
    let store = Store {
        account: "a",
        values: &sealed(top.path()),
        handles: &Mutex::default(),
    };
    begin(&store, documents.path(), "one", "r");
    work(&store, documents.path());
}

#[test]
fn documents_tables_collisions_and_receipts() {
    with_store(|store, root| {
        fs::create_dir(root.join("reports")).unwrap();
        for path in ["hello.txt", "reports/hello.md"] {
            assert_eq!(create(store, "r", path, text(path))["text"], "Created.");
            assert_eq!(fs::read(root.join(path)).unwrap(), b"a whole document");
            assert_eq!(store.card("one", "r", path).unwrap(), b"a whole document");
            assert!(store.card("other", "r", path).is_err());
        }
        let rows = json!([["=1+2", "-32", "a,\"b", "+12", "\t4"]]);
        for path in ["table.csv", "table.xlsx"] {
            let result = create(
                store,
                "r",
                path,
                json!({"folder":0,"path":path,"rows":rows}),
            );
            assert_eq!(result["text"], "Created.");
        }
        assert_eq!(
            fs::read_to_string(root.join("table.csv")).unwrap(),
            "\u{feff}\"'=1+2\",\"-32\",\"a,\"\"b\",\"+12\",\"\t4\"\r\n"
        );
        let mut book =
            zip::ZipArchive::new(fs::File::open(root.join("table.xlsx")).unwrap()).unwrap();
        let mut xml = |name: &str| std::io::read_to_string(book.by_name(name).unwrap()).unwrap();
        assert!(xml("xl/sharedStrings.xml").contains("<t>=1+2</t>"));
        let sheet = xml("xl/worksheets/sheet1.xml");
        assert!(sheet.contains("r=\"A1\" t=\"s\""));
        assert!(!sheet.contains("<f>"));
        fs::write(root.join("hello.txt"), "original").unwrap();
        assert!(store.card("one", "r", "hello.txt").is_err());
        assert_eq!(
            create(store, "r", "again", text("hello.txt"))["text"],
            "Name already in use. Choose another name."
        );
        assert_eq!(fs::read(root.join("hello.txt")).unwrap(), b"original");
        for i in 0..5 {
            let path = format!("{i}.txt");
            assert_eq!(
                create(store, "r", &path, text(&path))["error"].is_null(),
                i < 4
            );
        }
        store.control(Action::Finish { run: "r".into() }).unwrap();
        assert_eq!(
            store.outcome("one", "r", "table.csv").unwrap()["text"],
            "Created."
        );
        assert!(store.card("one", "r", "table.xlsx").is_ok());
    });
}

#[test]
fn xlsx_keeps_amounts_numeric_and_identifiers_and_formulas_literal() {
    with_store(|store, root| {
        let path = "amounts.xlsx";
        let numbers = [
            "0",
            "-32",
            "0.25",
            "-0.0012",
            "123456789012345",
            "0.000123456789012345",
        ];
        let tiny = format!("0.{}1", "0".repeat(350));
        let literal = [
            "001",
            "-01.50",
            "1234567890123456",
            "0.1234567890123456",
            "2027-01-02",
            "3/4",
            "5%",
            "$2",
            "=1+1",
            "+12",
            "@SUM(A1)",
            "\t5",
            "-2+3",
            "1e6",
            "1.2.3",
            " 12",
            "12.",
            ".5",
            &tiny,
        ];
        let rows: Vec<_> = numbers
            .iter()
            .chain(&literal)
            .map(|value| [value])
            .collect();
        let result = create(
            store,
            "r",
            "sheet",
            json!({"folder":0,"path":path,"rows":rows}),
        );
        assert_eq!(result["text"], "Created.");
        let mut book = zip::ZipArchive::new(fs::File::open(root.join(path)).unwrap()).unwrap();
        let sheet =
            std::io::read_to_string(book.by_name("xl/worksheets/sheet1.xml").unwrap()).unwrap();
        let strings =
            std::io::read_to_string(book.by_name("xl/sharedStrings.xml").unwrap()).unwrap();
        for (i, amount) in numbers.iter().enumerate() {
            // The writer may serialize a small number in exponent notation.
            let (_, cell) = sheet
                .split_once(&format!(r#"<c r="A{}"><v>"#, i + 1))
                .unwrap();
            let (value, _) = cell.split_once("</v>").unwrap();
            assert_eq!(
                value.parse::<f64>().unwrap(),
                amount.parse::<f64>().unwrap()
            );
        }
        for (i, text) in literal.iter().enumerate() {
            assert!(
                sheet.contains(&format!(
                    r#"<c r="A{}" t="s"><v>{i}</v></c>"#,
                    numbers.len() + i + 1
                )),
                "{text}"
            );
            assert!(strings.contains(text), "{text}");
        }
        assert!(!sheet.contains("<f>"));
    });
}

#[test]
fn writing_needs_a_live_run_the_same_folder_and_manual_approval() {
    with_store(|store, root| {
        assert!(store.create("r", "early", text("a.md"), 0, true).is_err());
        store
            .control(Action::Begin {
                chat: "one".into(),
                run: "read".into(),
                folders: None,
                create: false,
                moving: false,
                edit: false,
            })
            .unwrap();
        assert!(store
            .create("read", "s", text("a.md"), UNTIL, true)
            .is_err());
        for (index, path) in [
            "../report.md",
            "/a.md",
            "C:/a.md",
            "a.txt:data.txt",
            "a.pdf",
            "a.docx",
            "a.xlsx",
            "new/a.md",
            "a.js",
            "x//y.md",
        ]
        .iter()
        .enumerate()
        {
            assert_eq!(
                create(store, "r", &index.to_string(), text(path))["error"],
                "refused"
            );
        }
        let large = json!({"folder":0,"path":"a.txt","content":"a".repeat(65536)});
        assert_eq!(create(store, "r", "big", large)["error"], "refused");
        #[cfg(unix)]
        {
            let other = tempfile::tempdir().unwrap();
            std::os::unix::fs::symlink(other.path(), root.join("out")).unwrap();
            assert_eq!(
                create(store, "r", "link", text("out/b.md"))["error"],
                "refused"
            );
            assert!(!other.path().join("b.md").exists());
        }
        let mode = |chat: &str, manual| {
            store
                .control(Action::Mode {
                    chat: chat.into(),
                    manual,
                })
                .unwrap()
        };
        assert_eq!(mode("one", None), false);
        assert_eq!(mode("one", Some(true)), true);
        assert_eq!(mode("next", None), true);
        mode("next", Some(false));
        assert_eq!(mode("one", None), true);
        assert!(store.create("r", "s", text("a.md"), UNTIL, false).is_err());
        let id = store
            .control(Action::Folders {
                chat: Some("one".into()),
            })
            .unwrap()[0]["id"]
            .as_str()
            .unwrap()
            .to_owned();
        store
            .control(Action::Remove {
                id,
                chat: Some("one".into()),
            })
            .unwrap();
        assert!(store.create("r", "s", text("a.md"), UNTIL, true).is_err());
        assert!(!root.join("a.md").exists());
    });
}

#[test]
fn two_chats_race_for_the_same_name() {
    with_store(|store, root| {
        begin(store, root, "two", "r2");
        let barrier = std::sync::Barrier::new(2);
        let write = |run: &str| {
            barrier.wait();
            create(
                store,
                run,
                "step",
                json!({"folder":0,"path":"same.txt","content":run}),
            )
        };
        std::thread::scope(|scope| {
            let a = scope.spawn(|| write("r"));
            let b = write("r2");
            let a = a.join().unwrap();
            assert_ne!(a["error"].is_null(), b["error"].is_null());
            assert_eq!(
                fs::read_to_string(root.join("same.txt")).unwrap(),
                if a["error"].is_null() { "r" } else { "r2" }
            );
        });
    });
}

// Each process gets the same ephemeral key through its own mock keychain.
fn open(root: &Path, key: &str) -> SealedValues {
    let keys = keyring_core::mock::Store::new().unwrap();
    keys.build(
        crate::KEY_SERVICE,
        &hex::encode(Sha256::digest(b"chat folders.a")),
        None,
    )
    .unwrap()
    .set_password(key)
    .unwrap();
    SealedValues::new(root.join("sealed"), move || Some(keys.clone()))
}

#[test]
fn power_loss() {
    if let Ok(root) = std::env::var("CHAT_TEST_DOCUMENTS") {
        let root = Path::new(&root);
        let values = open(root, &std::env::var("CHAT_TEST_MOCK_KEY").unwrap());
        let store = Store {
            account: "a",
            values: &values,
            handles: &Mutex::default(),
        };
        begin(&store, &root.join("docs"), "one", "r");
        create(&store, "r", "s", text("a.md"));
        panic!("checkpoint not reached");
    }
    for stage in [
        "intent",
        "allocated",
        "opened",
        "partial",
        "written",
        "flushed",
        "readback",
        "published",
        "directory",
        "verified",
        "result",
        "replaced",
        "changed",
    ] {
        let top = tempfile::Builder::new().prefix("work").tempdir().unwrap();
        let docs = top.path().join("docs");
        fs::create_dir(&docs).unwrap();
        let key = hex::encode(Key::generate());
        let status = Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "folder::tests::creation::power_loss"])
            .env("CHAT_TEST_MOCK_KEY", &key)
            .env(
                "CHAT_TEST_KILL",
                if matches!(stage, "replaced" | "changed") {
                    "verified"
                } else {
                    stage
                },
            )
            .env("CHAT_TEST_DOCUMENTS", top.path())
            .status()
            .unwrap();
        assert!(!status.success() && status.code() != Some(101), "{stage}");
        let published = matches!(stage, "published" | "directory" | "verified" | "result");
        let target = docs.join("a.md");
        let changed = matches!(stage, "replaced" | "changed");
        assert_eq!(target.exists(), published || changed, "{stage}");
        if stage == "replaced" {
            fs::rename(&target, top.path().join("ours.md")).unwrap();
            fs::write(&target, "a whole document").unwrap();
        }
        if stage == "changed" {
            fs::write(&target, "other content").unwrap();
        }
        let values = open(top.path(), &key);
        let store = Store {
            account: "a",
            values: &values,
            handles: &Mutex::default(),
        };
        let answer = store.outcome("one", "r", "s").unwrap();
        assert_eq!(answer["text"] == "Created.", published, "{stage} {answer}");
        if changed {
            assert_eq!(answer["error"], "refused");
            assert_eq!(create(&store, "r", "s", text("a.md")), answer);
            assert_eq!(
                fs::read_to_string(&target).unwrap(),
                if stage == "changed" {
                    "other content"
                } else {
                    "a whole document"
                }
            );
            continue;
        }
        // Before we know the staging identity the best we can do is leave
        // the zero-byte temporary alone. It might now be somebody else's.
        if stage == "allocated" {
            let entry = fs::read_dir(&docs).unwrap().next().unwrap().unwrap();
            assert_eq!(entry.metadata().unwrap().len(), 0);
            assert!(entry.file_name().to_string_lossy().ends_with(".tmp"));
        } else {
            assert_eq!(fs::read_dir(&docs).unwrap().count(), usize::from(published));
        }
        if published {
            assert_eq!(fs::read(docs.join("a.md")).unwrap(), b"a whole document");
            fs::remove_file(docs.join("a.md")).unwrap();
        }
        assert_eq!(create(&store, "r", "s", text("a.md")), answer);
        assert!(!docs.join("a.md").exists());
    }
}

#[cfg(unix)]
#[test]
fn read_only_folder() {
    use std::os::unix::fs::PermissionsExt;
    with_store(|store, root| {
        fs::set_permissions(root, fs::Permissions::from_mode(0o500)).unwrap();
        // A privileged test runner can bypass mode bits.
        if fs::File::create(root.join("probe")).is_err() {
            assert_eq!(create(store, "r", "s", text("a.md"))["error"], "refused");
            assert!(!root.join("a.md").exists());
        }
        fs::set_permissions(root, fs::Permissions::from_mode(0o700)).unwrap();
    });
}

#[cfg(target_os = "linux")]
#[test]
fn full_disk() {
    // A tiny, disposable tmpfs in the test container, separate from the journal.
    let Ok(dir) = std::env::var("CHAT_TEST_FULL_DISK") else {
        return;
    };
    let docs = tempfile::Builder::new()
        .prefix("documents")
        .tempdir_in(dir)
        .unwrap();
    let top = tempfile::tempdir().unwrap();
    let store = Store {
        account: "a",
        values: &sealed(top.path()),
        handles: &Mutex::default(),
    };
    begin(&store, docs.path(), "one", "r");
    let result = create(
        &store,
        "r",
        "s",
        json!({"folder":0,"path":"data.md","content":"x".repeat(32000)}),
    );
    assert_eq!(result["error"], "refused");
    assert_eq!(fs::read_dir(docs.path()).unwrap().count(), 0);
}

#[test]
fn first_decision_wins_across_windows_and_receipts_expire_together() {
    with_store(|store, root| {
        let deny = |step: &str| {
            store
                .control(Action::Remember {
                    run: "r".into(),
                    step: step.into(),
                    result: json!({"step":step,"text":"Denied.","error":"refused"}),
                    version: None,
                })
                .unwrap()
        };
        let denied = deny("one");
        assert_eq!(
            store
                .create("r", "one", text("one.md"), UNTIL, true)
                .unwrap(),
            denied
        );
        assert!(!root.join("one.md").exists());
        let created = create(store, "r", "two", text("two.md"));
        assert_eq!(deny("two"), created);
        assert_eq!(created["text"], "Created.");
        store.control(Action::Finish { run: "r".into() }).unwrap();
        let mut saved = Permissions::load(store.values, "chat folders.a").unwrap();
        assert!(!saved
            .journal
            .prune(SystemTime::now() + Duration::from_secs(29 * 86400)));
        assert!(saved
            .journal
            .prune(SystemTime::now() + Duration::from_secs(31 * 86400)));
        assert!(root.join("two.md").exists());
    });
}

#[test]
fn automatic_instructions_are_refused_in_any_path_component() {
    with_store(|store, root| {
        for dir in [
            ".claude/commands",
            ".obsidian",
            "Tool.app/Contents",
            "notes",
        ] {
            fs::create_dir_all(root.join(dir)).unwrap();
        }
        for (i, path) in [
            ".claude/commands/go.md",
            ".obsidian/x.md",
            "Tool.app/Contents/x.txt",
            ".hidden.md",
            "notes/.hidden/x.md",
            "．hidden/go.md",
            "Tool.ＡＰＰ/doc.md",
            "AGENTS.md",
            "AGENTS.override.md",
            "notes/agents.ＯＶＥＲＲＩＤＥ.MD",
            "CLAUDE.local.md",
            "notes/Ｃlaude.Local.MD",
            "copilot-instructions.md",
            "notes/Ｃlaude.md",
            "GeMiNi.Md",
            "ſKILL.md",
            "CMakeLists.txt",
            "requirements.TXT",
        ]
        .iter()
        .enumerate()
        {
            assert_eq!(
                create(store, "r", &i.to_string(), text(path))["text"],
                destination::REFUSAL,
                "{path}"
            );
            assert!(!root.join(path).exists());
        }
        begin(store, &root.join("Tool.app/Contents"), "two", "r2");
        assert_eq!(
            create(store, "r2", "root", text("doc.md"))["text"],
            destination::REFUSAL
        );
        assert_eq!(
            create(store, "r", "ok", text("notes/Été.md"))["text"],
            "Created."
        );
    });
}

#[test]
fn csv_guards_formula_positions_without_changing_other_text() {
    with_store(|store, root| {
        let rows = json!([
            [
                "b;=1+2;c",
                "b\n=1+2\nc",
                "b\t=1+2\tc",
                "＝1+2",
                "\u{200b}=1+2"
            ],
            [
                "\"=1+7",
                "b;\"=1+2",
                "b\n\"=1+4\nc",
                "a| \" ＋8",
                "b;'=1+8",
                "a\"=b"
            ],
            ["\t=1+2", "+49 170 1", "- point", "-5%", "x|  ＋3;－5\r＠x"],
            [
                "-5",
                "+3.2",
                "A+B",
                "a; b | text",
                "\tplain",
                "a@b",
                "a=b",
                "+-5"
            ]
        ]);
        assert_eq!(
            create(
                store,
                "r",
                "csv",
                json!({"folder":0,"path":"t.csv","rows":rows})
            )["text"],
            "Created."
        );
        assert_eq!(fs::read_to_string(root.join("t.csv")).unwrap(), concat!(
            "\u{feff}\"b;'=1+2;c\",\"b\n'=1+2\nc\",\"b\t'=1+2\tc\",\"'＝1+2\",\"\u{200b}'=1+2\"\r\n",
            "\"\"\"'=1+7\",\"b;\"\"'=1+2\",\"b\n\"\"'=1+4\nc\",\"a| \"\" '＋8\",\"b;'=1+8\",\"a\"\"=b\"\r\n",
            "\"\t'=1+2\",\"'+49 170 1\",\"'- point\",\"'-5%\",\"x|  '＋3;'－5\r'＠x\"\r\n",
            "\"-5\",\"+3.2\",\"A+B\",\"a; b | text\",\"\tplain\",\"a@b\",\"a=b\",\"'+-5\"\r\n"
        ));
    });
}

#[cfg(windows)]
#[test]
fn network_paths_are_refused_before_staging() {
    for path in [r"\\server\share\dir", r"\\?\UNC\server\share\dir"] {
        assert!(!destination::local(Path::new(path)));
    }
    for path in [r"C:\dir", r"\\?\C:\dir"] {
        assert!(destination::local(Path::new(path)));
    }
}

#[cfg(windows)]
#[test]
fn loopback_share_leaves_no_temporary_file() {
    // Use only the runner's existing administrative share. Never create a
    // share or change permissions on the machine running the tests.
    if std::env::var_os("GITHUB_ACTIONS").is_none() {
        return;
    }
    with_store(|store, root| {
        let local = root.to_str().unwrap();
        let (drive, rest) = local.split_once(':').unwrap();
        let share = PathBuf::from(format!(r"\\localhost\{drive}${rest}"));
        assert_eq!(fs::read_dir(&share).unwrap().count(), 0);
        begin(store, &share, "network", "net");
        let result = create(store, "net", "s", text("notes.md"));
        assert_eq!(result["error"], "refused");
        assert_eq!(fs::read_dir(root).unwrap().count(), 0);
    });
}

#[test]
fn refused_attempts_cannot_fill_the_journal() {
    with_store(|store, root| {
        fs::write(root.join("taken.md"), "mine").unwrap();
        for i in 0..200 {
            assert_eq!(
                create(store, "r", &i.to_string(), text("taken.md"))["error"],
                "refused"
            );
        }
        let saved = Permissions::load(store.values, "chat folders.a").unwrap();
        let entries = serde_json::to_value(saved.journal).unwrap();
        assert_eq!(entries["entries"].as_array().unwrap().len(), 32);
        assert_eq!(fs::read(root.join("taken.md")).unwrap(), b"mine");
        assert_eq!(
            create(store, "r", "last", text("free.md"))["error"],
            "refused"
        );
        begin(store, root, "two", "r2");
        assert_eq!(
            create(store, "r2", "last", text("free.md"))["text"],
            "Created."
        );
    });
}

#[test]
fn revocation_during_staging_reports_the_interruption_and_forgets_the_file() {
    for chat in [Some("one".to_owned()), None] {
        with_store(|store, root| {
            let grant = store
                .with(false, |_, p| Ok(p.selected("one")[0].clone()))
                .unwrap();
            let bytes = b"a whole document";
            let mut entry = journal::Entry {
                kind: journal::Kind::Made,
                #[cfg(feature = "folder-move")]
                stamp: None,
                size: 0,
                previous: String::new(),
                undone: false,
                uncertain: false,
                at: SystemTime::now(),
                chat: "one".into(),
                run: "r".into(),
                step: "s".into(),
                grant: grant.id.clone(),
                folder: None,
                path: "late.md".into(),
                hash: hex::encode(Sha256::digest(bytes)),
                temporary: ".staging.tmp".into(),
                identity: None,
                result: None,
            };
            store
                .with(true, |_, p| {
                    p.journal.entries.push(entry.clone());
                    Ok(())
                })
                .unwrap();
            let calls = std::cell::Cell::new(0);
            let result = entry.write(store, &grant, bytes, || {
                calls.set(calls.get() + 1);
                if calls.get() == 2 {
                    store.control(Action::Remove {
                        id: grant.id.clone(),
                        chat: chat.clone(),
                    })?;
                }
                store.with(false, |_, p| {
                    p.grant("r", 0, UNTIL)?;
                    Ok(())
                })
            });
            assert!(result.is_err());
            assert_eq!(calls.get(), 2);
            assert_eq!(fs::read_dir(root).unwrap().count(), 0);
            let mut saved = Permissions::load(store.values, "chat folders.a").unwrap();
            assert!(saved.runs.is_empty());
            assert!(saved.journal.entries.is_empty());
            assert!(!serde_json::to_string(&saved).unwrap().contains("late.md"));
            assert_eq!(
                store.outcome("one", "r", "s").unwrap(),
                journal::unverified("s")
            );
            assert!(store.outcome("two", "r", "s").unwrap().is_null());
            assert!(saved
                .journal
                .prune(SystemTime::now() + Duration::from_secs(32 * 60)));
            assert!(saved.journal.late("one", "r", "s").is_none());
        });
    }
}

#[test]
fn removing_a_folder_or_chat_forgets_only_its_own_receipts_and_settings() {
    with_store(|store, root| {
        begin(store, root, "two", "r2");
        let result = create(store, "r", "a", text("saved.md"));
        create(store, "r2", "b", text("other.md"));
        store
            .control(Action::Mode {
                chat: "two".into(),
                manual: Some(true),
            })
            .unwrap();
        let id = store
            .with(false, |_, p| Ok(p.selected("one")[0].id.clone()))
            .unwrap();
        store
            .control(Action::Remove {
                id: id.clone(),
                chat: Some("one".into()),
            })
            .unwrap();
        assert_eq!(store.outcome("one", "r", "a").unwrap(), result);
        assert!(store.card("one", "r", "a").is_err());
        assert!(store.card("two", "r2", "b").is_ok());
        store
            .control(Action::Gone {
                chats: vec!["two".into()],
            })
            .unwrap();
        let saved = Permissions::load(store.values, "chat folders.a").unwrap();
        assert!(saved.runs.is_empty());
        assert!(saved.journal.entries.is_empty());
        assert!(!saved.journal.modes.contains_key("two"));
        assert!(saved.selected("two").is_empty());
        assert!(saved.journal.manual);
        assert!(store.outcome("two", "r2", "b").unwrap().is_null());
        store
            .control(Action::Gone {
                chats: vec!["one".into()],
            })
            .unwrap();
        assert!(store.outcome("one", "r", "a").unwrap().is_null());
        assert_eq!(fs::read_dir(root).unwrap().count(), 2);
    });
}

#[test]
fn reserved_and_misleading_names_are_refused_on_all_platforms() {
    with_store(|store, root| {
        fs::write(root.join("Budget.md"), "mine").unwrap();
        for (i, path) in [
            "con.txt",
            "LPT1.csv.md",
            "com¹.txt",
            "Prn .md",
            "Nul/report.txt",
            "AUX.txt",
            "Budget\u{200b}.md",
            "report\u{202e}fdp.txt",
            "a\u{00a0}.md",
            "x\u{2066}x/report.md",
            "a\u{fe0f}.txt",
        ]
        .iter()
        .enumerate()
        {
            assert_eq!(
                create(store, "r", &i.to_string(), text(path))["text"],
                destination::REFUSAL,
                "{path}"
            );
        }
        assert_eq!(fs::read_dir(root).unwrap().count(), 1);
        assert_eq!(fs::read(root.join("Budget.md")).unwrap(), b"mine");
        assert_eq!(
            create(store, "r", "normal", text("Completion 1.md"))["text"],
            "Created."
        );
    });
}

#[test]
fn a_chosen_emoji_root_is_usable_but_new_names_still_have_to_be_visible() {
    with_store(|store, root| {
        let family = root.join("❤️ Family").join("👩‍👧 Recipes");
        fs::create_dir_all(family.join("notes")).unwrap();
        begin(store, &family, "family", "cook");
        assert_eq!(
            create(store, "cook", "1", text("notes/menu.md"))["text"],
            "Created."
        );
        assert_eq!(
            fs::read(family.join("notes/menu.md")).unwrap(),
            b"a whole document"
        );
        assert_eq!(
            create(store, "cook", "2", text("notes/me\u{200d}nu.md"))["text"],
            destination::REFUSAL
        );
    });
}

#[cfg(windows)]
#[test]
fn a_short_alias_cannot_hide_an_instruction_directory_but_a_real_tilde_is_allowed() {
    // Use the runner's system volume, where NTFS creates short names.
    // Ask cmd for the alias actually assigned by Windows.
    let documents = tempfile::Builder::new()
        .prefix("documents")
        .tempdir_in(std::env::var_os("LOCALAPPDATA").unwrap())
        .unwrap();
    let root = documents.path();
    let top = tempfile::tempdir().unwrap();
    let store = Store {
        account: "a",
        values: &sealed(top.path()),
        handles: &Mutex::default(),
    };
    fs::create_dir_all(root.join(".claude/commands")).unwrap();
    let short = Command::new("cmd.exe")
        .current_dir(root)
        .args(["/D", "/C", "for %I in (.claude) do @echo %~snxI"])
        .output()
        .unwrap();
    assert!(short.status.success());
    let alias = std::str::from_utf8(&short.stdout).unwrap().trim();
    assert!(
        !alias.starts_with('.'),
        "expected an NTFS short name, got {alias}"
    );
    assert!(root.join(alias).join("commands").is_dir());
    begin(&store, root, "one", "r");
    let request = text(&format!("{alias}/commands/go.md"));
    assert_eq!(
        create(&store, "r", "s", request)["text"],
        destination::REFUSAL
    );
    assert_eq!(
        fs::read_dir(root.join(".claude/commands")).unwrap().count(),
        0
    );

    fs::create_dir(root.join("NOTES~1")).unwrap();
    assert_eq!(
        create(&store, "r", "valid", text("NOTES~1/plan.md"))["text"],
        "Created."
    );
    assert_eq!(
        fs::read(root.join("NOTES~1/plan.md")).unwrap(),
        b"a whole document"
    );
}
