use stackport_core::Store;

#[test]
fn chart_export_keeps_exact_values_and_rejects_masked_fields_and_invalid_files() {
    let temp = tempfile::tempdir().unwrap();
    let store = Store::open(&temp.path().join("workspace.sqlite")).unwrap();
    store
        .save_column_mask_settings(1, vec!["mail".into()])
        .unwrap();
    store.activate_column_mask().unwrap();
    let file = temp.path().join("summary.csv");
    let path = file.to_str().unwrap();
    let rows = vec![(
        " =1+1".to_owned(),
        "-9007199254740993.25".to_owned(),
        2,
        true,
    )];
    let write = |dimension, measure, data: &[_]| {
        store.save_chart_csv(path, dimension, measure, "sum", data)
    };
    assert!(write(Some("MAIL:1"), Some("value"), &rows).is_err());
    assert!(write(Some("region"), Some("mail"), &rows).is_err());
    assert!(write(
        Some("region"),
        Some("value"),
        &[("a".into(), "-1+3".into(), 1, false)]
    )
    .is_err());
    assert!(write(Some("region"), Some("value"), &vec![rows[0].clone(); 13]).is_err());
    assert!(!file.exists());
    let report = write(Some("region"), Some("value"), &rows).unwrap();
    assert_eq!(report.protected_fields, 1);
    assert_eq!(report.rows, 1);
    assert!(write(Some("region"), Some("value"), &rows).is_err());
    let content = std::fs::read_to_string(file).unwrap();
    assert!(content.contains("합계 · value"));
    assert!(content.contains("\"' =1+1\",-9007199254740993.25,2,\"예\""));
}
