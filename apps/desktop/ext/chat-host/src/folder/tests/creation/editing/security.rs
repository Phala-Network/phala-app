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
                change(store, "r", before, path, before, after)["error"],
                "refused"
            );
        }
    });
}
