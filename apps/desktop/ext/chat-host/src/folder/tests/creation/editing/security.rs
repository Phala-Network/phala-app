use super::*;
#[test]
fn csv_checks_only_new_or_altered_cells() {
    with_store(|store, root| {
        let path = "phones.csv";
        fs::write(root.join(path), "name,phone,note\nAnna,+49 30 123,- new\n").unwrap();
        read(store, "r", path);
        assert_eq!(
            change(store, "r", "s", path, "Anna", "Ann")["text"],
            "Changed."
        );
        read(store, "r", path);
        for (before, after) in [("123", "456"), ("Ann", "X,=1+2"), ("Ann", "X;@bad")] {
            assert_eq!(
                change(store, "r", after, path, before, after)["error"],
                "refused"
            );
        }
    });
}

const PLACE: &str = "chat folders.a";
fn saved(store: &Store) -> Value {
    let Opened::Ready { items, .. } = store.values.open(PLACE).unwrap() else {
        panic!()
    };
    let (_, text) = items.iter().find(|(key, _)| key == "permissions").unwrap();
    serde_json::from_str(text).unwrap()
}

fn edited(store: &Store, root: &Path) -> PathBuf {
    let file = root.join("mine.md");
    fs::write(&file, "my own text").unwrap();
    read(store, "r", "mine.md");
    assert_eq!(
        change(store, "r", "s", "mine.md", "my own", "edited")["text"],
        "Changed."
    );
    finish(store, "r");
    file
}

#[test]
fn older_readers_must_refuse_and_missing_kind_never_trashes() {
    with_store(|store, root| {
        let file = edited(store, root);
        let Opened::Ready { items, .. } = store.values.open(PLACE).unwrap() else {
            panic!()
        };
        // Batch 2 accepts only permissions and attachment markers.
        assert!(items
            .iter()
            .any(|(k, _)| k != "permissions" && !k.starts_with("attached.")));
        let mut data = saved(store);
        assert!(data.get("runs").is_none());
        assert_eq!(
            items
                .iter()
                .filter(|(key, _)| key.starts_with("copy."))
                .count(),
            2
        );
        let entry = data["journal"]["entries"][0].as_object_mut().unwrap();
        assert!(!entry.contains_key("change"));
        assert!(entry.remove("kind").is_some());
        store
            .values
            .set(PLACE, "permissions", &data.to_string())
            .unwrap();
        assert!(store
            .rewind("one", "w", "prepare", Some(json!({"runs":["r"]})))
            .is_err());
        assert_eq!(fs::read(file).unwrap(), b"edited text");
    });
}

#[test]
fn quota_is_shared_by_runs_and_releases_only_unreferenced_copies() {
    with_store(|store, root| {
        let file = edited(store, root);
        let mut data = saved(store);
        let receipt = &mut data["journal"]["entries"][0];
        receipt["size"] = json!(64 * 1024 * 1024);
        store
            .values
            .set(PLACE, "permissions", &data.to_string())
            .unwrap();
        begin(store, root, "one", "later");
        read(store, "later", "mine.md");
        let reply = change(store, "later", "next", "mine.md", "edited", "new");
        assert!(reply["text"].as_str().unwrap().contains("64 MiB"));
        assert_eq!(fs::read(file).unwrap(), b"edited text");
        store
            .control(Action::Gone {
                chats: vec!["one".into()],
            })
            .unwrap();
        let Opened::Ready { items, .. } = store.values.open(PLACE).unwrap() else {
            panic!()
        };
        assert!(!items.iter().any(|(_, v)| v.contains("my own text")));
    });
}
fn interrupted(store: &Store, root: &Path, rewind: bool) -> PathBuf {
    let file = edited(store, root);
    if rewind {
        phase(store, "prepare");
    }
    store
        .with(true, |_, p| {
            if rewind {
                let r = p.journal.rewinds.get_mut("one").unwrap();
                r.phase = "files".into();
                r.started = true;
                r.pristine = false;
            } else {
                p.journal.entries[0].result = None;
            }
            Ok(())
        })
        .unwrap();
    fs::write(&file, if rewind { "my ted text" } else { "ediown text" }).unwrap();
    file
}

#[test]
fn unplugged_edit_keeps_the_file_reserved_until_recovery() {
    with_store(|store, root| {
        let file = interrupted(store, root, false);
        let away = root.with_extension("offline");
        fs::rename(root, &away).unwrap();
        let recovery = store.recovery().unwrap();
        fs::rename(&away, root).unwrap();
        assert_eq!(recovery["waiting"]["one"], json!(["mine.md"]));
        begin(store, root, "two", "second");
        read(store, "second", "mine.md");
        assert_eq!(
            change(store, "second", "new", "mine.md", "edi", "other")["error"],
            "refused"
        );
        store.recovery().unwrap();
        assert_eq!(fs::read(file).unwrap(), b"my own text");
    });
}

#[test]
fn unplugged_rewind_resumes_its_partial_write() {
    with_store(|store, root| {
        let file = interrupted(store, root, true);
        let away = root.with_extension("offline");
        fs::rename(root, &away).unwrap();
        let result = store.rewind("one", "rewind", "files", None);
        fs::rename(&away, root).unwrap();
        assert_eq!(result.unwrap()["paused"], json!(["mine.md"]));
        assert_eq!(phase(store, "files")["skipped"], json!([]));
        assert_eq!(fs::read(file).unwrap(), b"my own text");
    });
}
#[test]
fn uncertain_copy_survives_rewind_expiry_and_removal_until_dismissed() {
    with_store(|store, root| {
        let file = interrupted(store, root, false);
        fs::write(&file, "other editor").unwrap();
        store.recovery().unwrap();
        phase(store, "prepare");
        assert_eq!(phase(store, "files")["skipped"], json!(["mine.md"]));
        phase(store, "draft");
        phase(store, "done");
        let id = saved(store)["grants"][0]["id"].as_str().unwrap().to_owned();
        store.control(Action::Remove { id, chat: None }).unwrap();
        store
            .with(true, |_, p| {
                p.journal
                    .prune(SystemTime::now() + Duration::from_secs(31 * 86400));
                Ok(())
            })
            .unwrap();
        let status = store.recovery().unwrap();
        assert_eq!(
            status["review"]["one"],
            json!([{"path":"mine.md","run":"r","step":"s","at":status["backups"][0]["at"]}])
        );
        assert_eq!(
            store.original("one", "r", "s", false).unwrap(),
            b"my own text"
        );
        store
            .control(
                serde_json::from_value(
                    json!({"action":"dismissBackup","chat":"one","run":"r","step":"s"}),
                )
                .unwrap(),
            )
            .unwrap();
        assert!(store.original("one", "r", "s", false).is_err());
        assert_eq!(store.recovery().unwrap()["review"], json!({}));
        assert_eq!(fs::read(file).unwrap(), b"other editor");
    });
}
#[test]
fn old_permission_does_not_expand_on_auto_or_manual() {
    with_store(|store, root| {
        let file = root.join("mine.md");
        fs::write(&file, "mine").unwrap();
        read(store, "r", "mine.md");
        let mut data = saved(store);
        data["grants"][0].as_object_mut().unwrap().remove("scope");
        store
            .values
            .set(PLACE, "permissions", &data.to_string())
            .unwrap();
        for approved in [false, true] {
            let reply = store
                .edit(
                    "r",
                    "s",
                    json!({"folder":0,"path":"mine.md","before":"mine","after":"theirs"}),
                    UNTIL,
                    approved,
                    || {},
                )
                .unwrap();
            assert_eq!(reply["error"], "refused");
        }
        assert_eq!(fs::read(&file).unwrap(), b"mine");
        let upgrade = |scope| Action::Upgrade {
            run: "r".into(),
            folder: 0,
            id: data["grants"][0]["id"].as_str().unwrap().into(),
            scope,
            until: UNTIL,
        };
        assert_eq!(
            create(store, "r", "new", text("new.txt"))["error"],
            "refused"
        );
        store.control(upgrade(Scope::Create)).unwrap();
        assert_eq!(
            create(store, "r", "ok", text("new.txt"))["text"],
            "Created."
        );
        assert_eq!(
            change(store, "r", "still", "mine.md", "mine", "other")["error"],
            "refused"
        );
        store.control(upgrade(Scope::Change)).unwrap();
        assert_eq!(
            change(store, "r", "now", "mine.md", "mine", "other")["text"],
            "Changed."
        );
        assert_eq!(saved(store)["grants"][0]["scope"], "change");
    });
}

#[test]
fn missing_older_snapshot_leaves_the_entire_chain_alone() {
    with_store(|store, root| {
        let file = root.join("mine.md");
        fs::write(&file, "original").unwrap();
        for (old, new) in [("original", "first"), ("first", "second")] {
            read(store, "r", "mine.md");
            assert_eq!(
                change(store, "r", new, "mine.md", old, new)["text"],
                "Changed."
            );
        }
        finish(store, "r");
        let key = store
            .with(false, |_, p| Ok(p.journal.entries[0].keys()[0].clone()))
            .unwrap();
        store.values.remove(PLACE, &key).unwrap();
        assert_eq!(
            store.preview("one", &[json!("r")]).unwrap()[0]["kept"],
            true
        );
        phase(store, "prepare");
        assert_eq!(phase(store, "files")["skipped"], json!(["mine.md"]));
        assert_eq!(fs::read(file).unwrap(), b"second");
    });
}

#[test]
fn drive_missing_before_first_undo_does_not_finish_rewind() {
    with_store(|store, root| {
        let file = edited(store, root);
        phase(store, "prepare");
        let away = root.with_extension("offline");
        fs::rename(root, &away).unwrap();
        let result = store.rewind("one", "rewind", "files", None);
        fs::rename(&away, root).unwrap();
        assert_eq!(result.unwrap()["paused"], json!(["mine.md"]));
        assert_eq!(phase(store, "files")["skipped"], json!([]));
        assert_eq!(fs::read(file).unwrap(), b"my own text");
    });
}

#[test]
fn deleted_chat_leaves_only_the_unresolved_copy_in_settings() {
    for case in ["uncertain", "partial", "undo"] {
        with_store(|store, root| {
            let file = interrupted(store, root, case == "undo");
            if case == "uncertain" {
                fs::write(&file, "foreign").unwrap();
                store.recovery().unwrap();
            }
            let away = root.with_extension("offline");
            fs::rename(root, &away).unwrap();
            let grant = saved(store)["grants"][0]["id"].as_str().unwrap().to_owned();
            store
                .control(Action::Gone {
                    chats: vec!["one".into()],
                })
                .unwrap();
            let status = store.recovery().unwrap();
            fs::rename(away, root).unwrap();
            assert_eq!(status["rewinds"], json!({}));
            assert_eq!(
                status["backups"],
                json!([{"chat":"one","run":"r","step":"s","grant":grant,"folder":root,"path":"mine.md","waiting":false,"gone":false,"at":status["review"]["one"][0]["at"]}]),
                "{case}"
            );
            assert_eq!(saved(store)["grants"][0]["chats"], json!([]));
            assert_eq!(
                store.original("one", "r", "s", false).unwrap(),
                b"my own text"
            );
            store
                .control(Action::Remove {
                    id: grant,
                    chat: None,
                })
                .unwrap();
            assert_eq!(store.recovery().unwrap()["backups"], status["backups"]);
            store
                .control(Action::DismissBackup {
                    chat: "one".into(),
                    run: "r".into(),
                    step: "s".into(),
                })
                .unwrap();
            assert!(store.original("one", "r", "s", false).is_err());
            assert_eq!(store.recovery().unwrap()["backups"], json!([]));
        });
    }
}

#[test]
fn waiting_copy_can_be_saved_without_waiting_for_the_drive() {
    with_store(|store, root| {
        interrupted(store, root, false);
        let away = root.with_extension("offline");
        fs::rename(root, &away).unwrap();
        let status = store.recovery().unwrap();
        fs::rename(away, root).unwrap();
        assert_eq!(status["backups"][0]["waiting"], true);
        assert_eq!(
            store.original("one", "r", "s", false).unwrap(),
            b"my own text"
        );
        store
            .control(Action::DismissBackup {
                chat: "one".into(),
                run: "r".into(),
                step: "s".into(),
            })
            .unwrap();
        assert_eq!(store.recovery().unwrap()["backups"], json!([]));
    });
}

#[test]
fn missing_or_replaced_file_closes_interrupted_step_as_uncertain() {
    for rewind in [false, true] {
        for removed in [false, true] {
            with_store(|store, root| {
                let file = interrupted(store, root, rewind);
                fs::rename(&file, root.join("away.md")).unwrap();
                if !removed {
                    fs::write(&file, "new bytes").unwrap();
                }
                let recovery = store.recovery().unwrap();
                assert_eq!(recovery["waiting"], json!({}));
                if !rewind {
                    phase(store, "prepare");
                }
                assert_eq!(phase(store, "files")["skipped"], json!(["mine.md"]));
                assert_eq!(
                    store.original("one", "r", "s", false).unwrap(),
                    b"my own text"
                );
                if removed {
                    assert!(!file.exists());
                } else {
                    assert_eq!(fs::read(file).unwrap(), b"new bytes");
                }
            })
        }
    }
}

#[test]
fn broken_snapshot_cannot_trap_an_edit_or_rewind() {
    for rewind in [false, true] {
        with_store(|store, root| {
            let file = interrupted(store, root, rewind);
            let key = store
                .with(false, |_, p| Ok(p.journal.entries[0].keys()[1].clone()))
                .unwrap();
            store.values.remove(PLACE, &key).unwrap();
            assert_eq!(store.recovery().unwrap()["waiting"], json!({}));
            if rewind {
                assert_eq!(phase(store, "files")["skipped"], json!(["mine.md"]));
            }
            assert_eq!(
                store.original("one", "r", "s", false).unwrap(),
                b"my own text"
            );
            assert_eq!(
                fs::read(file).unwrap(),
                if rewind {
                    b"my ted text"
                } else {
                    b"ediown text"
                }
            );
            assert_eq!(store.recovery().unwrap()["backups"][0]["gone"], false);
            let key = store
                .with(false, |_, p| Ok(p.journal.entries[0].keys()[0].clone()))
                .unwrap();
            store.values.remove(PLACE, &key).unwrap();
            assert_eq!(store.recovery().unwrap()["backups"][0]["gone"], true);
        })
    }
}

#[test]
fn waiting_edit_holds_only_its_own_file_during_rewind() {
    with_store(|store, root| {
        let file = interrupted(store, root, false);
        begin(store, root, "one", "next");
        let other = root.join("other.md");
        fs::write(&other, "mine").unwrap();
        read(store, "next", "other.md");
        assert_eq!(
            change(store, "next", "s2", "other.md", "mine", "ours")["text"],
            "Changed."
        );
        finish(store, "next");
        store
            .rewind(
                "one",
                "rewind",
                "prepare",
                Some(json!({"runs":["r","next"],"approved":approved(store)})),
            )
            .unwrap();
        assert_eq!(phase(store, "files")["skipped"], json!(["mine.md"]));
        assert_eq!(fs::read(file).unwrap(), b"ediown text");
        assert_eq!(fs::read(other).unwrap(), b"mine");
    });
}

#[test]
fn end_here_lists_the_waiting_file_and_keeps_a_partial_undo() {
    with_store(|store, root| {
        let file = interrupted(store, root, true);
        let away = root.with_extension("offline");
        fs::rename(root, &away).unwrap();
        let waiting = store.rewind("one", "rewind", "files", None);
        fs::rename(away, root).unwrap();
        let waiting = waiting.unwrap();
        assert_eq!(waiting["paused"], json!(["mine.md"]));
        assert!(store
            .control(Action::Folders {
                chat: Some("one".into())
            })
            .is_ok());
        let result = phase(store, "endHere");
        assert_eq!(result["phase"], "chat");
        assert_eq!(result["skipped"], json!(["mine.md"]));
        phase(store, "draft");
        phase(store, "done");
        assert_eq!(
            store.original("one", "r", "s", false).unwrap(),
            b"my own text"
        );
        assert_eq!(fs::read(file).unwrap(), b"my ted text");
    });
}

#[test]
fn a_locked_file_does_not_delay_other_files_in_the_same_rewind() {
    with_store(|store, root| {
        for name in ["available.md", "locked.md"] {
            fs::write(root.join(name), "first").unwrap();
            read(store, "r", name);
            assert_eq!(
                change(store, "r", name, name, "first", "next")["text"],
                "Changed."
            );
        }
        finish(store, "r");
        let file = root.join("locked.md");
        let original = fs::metadata(&file).unwrap().permissions();
        let mut locked = original.clone();
        locked.set_readonly(true);
        fs::set_permissions(&file, locked).unwrap();
        phase(store, "prepare");
        let paused = phase(store, "files");
        fs::set_permissions(&file, original).unwrap();
        assert_eq!(paused["paused"], json!(["locked.md"]));
        assert_eq!(fs::read(root.join("available.md")).unwrap(), b"first");
        begin(store, root, "two", "second");
        read(store, "second", "locked.md");
        assert_eq!(
            change(store, "second", "x", "locked.md", "next", "foreign")["error"],
            "refused"
        );
        finish(store, "second");
        assert_eq!(phase(store, "files")["skipped"], json!([]));
        assert_eq!(fs::read(file).unwrap(), b"first");
    });
}

#[test]
fn oldest_and_last_originals_have_independent_dates_and_decisions() {
    for stop in ["end", "delete", "remove", "foreign", "edit"] {
        with_store(|store, root| {
            let file = root.join("mine.md");
            fs::write(&file, "mine").unwrap();
            for (old, new) in [("mine", "first"), ("first", "second"), ("second", "third")] {
                read(store, "r", "mine.md");
                assert_eq!(
                    change(store, "r", new, "mine.md", old, new)["text"],
                    "Changed."
                );
            }
            finish(store, "r");
            if stop != "edit" {
                phase(store, "prepare");
            }
            let at = SystemTime::now()
                .duration_since(SystemTime::UNIX_EPOCH)
                .unwrap()
                .as_millis() as u64
                - 3000;
            store
                .with(true, |_, p| {
                    for (i, e) in p.journal.entries.iter_mut().enumerate() {
                        e.at = SystemTime::UNIX_EPOCH + Duration::from_millis(at + i as u64 * 1000);
                    }
                    if stop == "edit" {
                        p.journal.entries[2].result = None;
                        return Ok(());
                    }
                    let r = p.journal.rewinds.get_mut("one").unwrap();
                    r.writing.push(p.journal.entries[2].temporary.clone());
                    r.pristine = false;
                    r.phase = "files".into();
                    Ok(())
                })
                .unwrap();
            fs::write(&file, "someone else").unwrap();
            if stop == "foreign" {
                phase(store, "files");
            } else if stop != "edit" {
                let away = root.with_extension("offline");
                fs::rename(root, &away).unwrap();
                assert_eq!(phase(store, "files")["paused"], json!(["mine.md"]));
                match stop {
                    "delete" => {
                        store
                            .control(Action::Gone {
                                chats: vec!["one".into()],
                            })
                            .unwrap();
                    }
                    "remove" => {
                        let id = saved(store)["grants"][0]["id"].as_str().unwrap().into();
                        store.control(Action::Remove { id, chat: None }).unwrap();
                    }
                    _ => {
                        phase(store, "endHere");
                    }
                }
                fs::rename(away, root).unwrap();
            }
            let status = store.recovery().unwrap();
            let copies = status["backups"].as_array().unwrap();
            assert_eq!(copies.len(), 2, "{stop}");
            for (i, step, body, time) in
                [(0, "first", "mine", at), (1, "third", "second", at + 2000)]
            {
                assert_eq!(copies[i]["step"], step);
                assert_eq!(copies[i]["at"], time);
                assert_eq!(status["review"]["one"][i]["at"], time);
                assert_eq!(
                    store.original("one", "r", step, false).unwrap(),
                    body.as_bytes()
                );
                store
                    .control(Action::DismissBackup {
                        chat: "one".into(),
                        run: "r".into(),
                        step: step.into(),
                    })
                    .unwrap();
                assert_eq!(
                    store.recovery().unwrap()["backups"]
                        .as_array()
                        .unwrap()
                        .len(),
                    1 - i
                );
            }
            assert_eq!(fs::read(&file).unwrap(), b"someone else");
        });
    }
}

#[test]
fn rewind_does_only_what_was_approved_and_names_the_rest() {
    with_store(|store, root| {
        let file = root.join("plan.md");
        fs::write(&file, "one").unwrap();
        read(store, "r", "plan.md");
        change(store, "r", "plan", "plan.md", "one", "two");
        create(store, "r", "mine", text("mine.md"));
        finish(store, "r");
        let mine = root.join("mine.md");
        let made = fs::read(&mine).unwrap();
        // The person read that this one stays. Then its bytes came back.
        fs::write(&mine, "changed since").unwrap();
        let listed = store.preview("one", &[json!("r")]).unwrap();
        assert_eq!(listed[0]["path"], "mine.md");
        assert_eq!(listed[0]["kept"], true);
        assert!(listed[1]["grant"].is_string());
        fs::write(&mine, &made).unwrap();
        let prepare = |approved: Value| {
            let data = json!({"runs":["r"],"approved":approved});
            store.rewind("one", "rewind", "prepare", Some(data))
        };
        assert!(prepare(Value::Null).is_err());
        // Put back was agreed to, which is not the trash.
        let mut agreement = approved(store);
        agreement["mine"][0]["action"] = json!("back");
        prepare(agreement).unwrap();
        assert_eq!(phase(store, "files")["skipped"], json!(["mine.md"]));
        assert_eq!(fs::read(mine).unwrap(), made);
        assert_eq!(fs::read(file).unwrap(), b"one");
    });
}
