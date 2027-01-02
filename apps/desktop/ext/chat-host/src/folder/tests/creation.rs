use super::*;
use keyring_core::api::CredentialStoreApi;
use std::{path::Path, process::Command};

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
    let documents = tempfile::tempdir().unwrap();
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
        let rows = json!([["=1+2", "-32", "a,\"b"]]);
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
            "\u{feff}\"'=1+2\",\"-32\",\"a,\"\"b\"\r\n"
        );
        assert!(fs::read(root.join("table.xlsx"))
            .unwrap()
            .starts_with(b"PK"));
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
fn writing_needs_a_live_run_the_same_folder_and_manual_approval() {
    with_store(|store, root| {
        assert!(store.create("r", "early", text("a.md"), 0, true).is_err());
        store
            .control(Action::Begin {
                chat: "one".into(),
                run: "read".into(),
                folders: None,
                create: false,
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

#[test]
fn power_loss() {
    // Each process gets the same ephemeral key through its own mock keychain.
    let open = |root: &Path, key: &str| {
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
    };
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
        "opened",
        "partial",
        "written",
        "flushed",
        "published",
        "directory",
        "verified",
        "result",
    ] {
        let top = tempfile::tempdir().unwrap();
        let docs = top.path().join("docs");
        fs::create_dir(&docs).unwrap();
        let key = hex::encode(Key::generate());
        let status = Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "folder::tests::creation::power_loss"])
            .env("CHAT_TEST_MOCK_KEY", &key)
            .env("CHAT_TEST_KILL", stage)
            .env("CHAT_TEST_DOCUMENTS", top.path())
            .status()
            .unwrap();
        assert!(!status.success() && status.code() != Some(101), "{stage}");
        let published = matches!(stage, "published" | "directory" | "verified" | "result");
        assert_eq!(docs.join("a.md").exists(), published, "{stage}");
        let values = open(top.path(), &key);
        let store = Store {
            account: "a",
            values: &values,
            handles: &Mutex::default(),
        };
        let answer = store.outcome("one", "r", "s").unwrap();
        assert_eq!(answer["text"] == "Created.", published, "{stage} {answer}");
        assert_eq!(fs::read_dir(&docs).unwrap().count(), usize::from(published));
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
    let docs = tempfile::tempdir_in(dir).unwrap();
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
