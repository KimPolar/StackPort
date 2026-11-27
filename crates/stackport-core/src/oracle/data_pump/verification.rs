use super::{inspect, query_error, run_job, Connection, Directory, DumpHeader, Job, PumpOutcome, Status, DB_TYPE_NUMBER, DB_TYPE_VARCHAR};
use crate::Result;

const COMPATIBILITY: &str = "BEGIN SYS.DBMS_UTILITY.DB_VERSION(:version,:compatibility); END;";
const VERIFY: &str = r"
DECLARE
    h NUMBER;
BEGIN
    h := SYS.DBMS_DATAPUMP.OPEN('IMPORT','SCHEMA',NULL,:job_name,'COMPATIBLE');
    SYS.DBMS_DATAPUMP.ADD_FILE(h,:file_name,:directory_name,
        filetype=>SYS.DBMS_DATAPUMP.KU$_FILE_TYPE_DUMP_FILE);
    SYS.DBMS_DATAPUMP.SET_PARAMETER(h,'VERIFY_ONLY',1);
    BEGIN
        SYS.DBMS_DATAPUMP.START_JOB(h);
    EXCEPTION WHEN OTHERS THEN
        IF SQLCODE != -31627 THEN RAISE; END IF;
    END;
    :job_handle := h;
EXCEPTION WHEN OTHERS THEN
    IF h IS NOT NULL THEN
        BEGIN SYS.DBMS_DATAPUMP.STOP_JOB(h,1,0,0); EXCEPTION WHEN OTHERS THEN NULL; END;
    END IF;
    RAISE;
END;";

pub(super) fn check_scope(connection: &Connection, directory: &Directory) -> Result<()> {
    if !directory.readable {
        return Err("체크섬을 검증하려면 Oracle 디렉터리에 READ 권한이 필요합니다.".into());
    }
    if !supported(connection)? {
        return Err("Data Pump 체크섬에는 Oracle COMPATIBLE 20.0 이상이 필요합니다.".into());
    }
    Ok(())
}

pub(super) fn supported(connection: &Connection) -> Result<bool> {
    let mut result = connection.execute_named(
        COMPATIBILITY,
        &[("version", &DB_TYPE_VARCHAR), ("compatibility", &DB_TYPE_VARCHAR)],
    ).map_err(query_error)?;
    let compatibility: String = result.out_bind_data().get("compatibility").map_err(query_error)?;
    Ok(compatibility.split('.').next().and_then(|major| major.parse::<u32>().ok()).is_some_and(|major| major >= 20))
}

pub(super) fn verify_created_dump(connection: &Connection, job: &Job, outcome: &mut PumpOutcome) {
    let read = || inspect(connection, outcome.directory.clone(), outcome.filename.clone(), Some(outcome.job.clone()));
    let Ok(header) = read() else {
        unconfirmed(outcome, "덤프를 만들었지만 Oracle 헤더를 확인할 수 없습니다.");
        return;
    };
    if !header.has_single_file_master() {
        unconfirmed(outcome, "덤프를 만들었지만 단일 파일의 마스터 정보를 확인할 수 없습니다.");
        return;
    }
    let check = verify(connection, job, &header);
    if !matches!(check.status, Status::Succeeded) {
        outcome.error_code = check.error_code;
        outcome.error_count = check.error_count;
        unconfirmed(outcome, "덤프를 만들었지만 Oracle 체크섬 검증을 마치지 못했습니다. 서버 파일을 확인하세요.");
        return;
    }
    if !read().is_ok_and(|current| current == header) {
        unconfirmed(outcome, "검증하는 동안 Oracle 덤프 헤더가 변경되었습니다. 서버 파일을 확인하세요.");
        return;
    }
    outcome.verified_dump = Some(header);
}

fn verify(connection: &Connection, job: &Job, header: &DumpHeader) -> PumpOutcome {
    let id = job.id.simple().to_string();
    let verify_job = format!("SP_CHK_{}", &id[..22]).to_ascii_uppercase();
    let outcome = PumpOutcome::new(header.directory.clone(), header.filename.clone(), verify_job);
    run_job(connection, job, outcome, |outcome| {
        let mut result = connection.execute_named(
            VERIFY,
            &[
                ("job_name", &outcome.job),
                ("file_name", &outcome.filename),
                ("directory_name", &outcome.directory.name),
                ("job_handle", &DB_TYPE_NUMBER),
            ],
        )?;
        result.out_bind_data().get("job_handle")
    })
}

fn unconfirmed(outcome: &mut PumpOutcome, message: &'static str) {
    outcome.status = Status::Unconfirmed;
    outcome.message = Some(message);
}
