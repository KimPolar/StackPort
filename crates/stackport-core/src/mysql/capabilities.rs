use super::{plan::PlanFormat, Conn, Queryable, ReadError, ReadResult};
use crate::Result;
use serde::Serialize;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub(super) struct Capabilities {
    estimate: Option<PlanFormat>,
    analyze: Option<PlanFormat>,
}

trait Probe {
    async fn accepts(&mut self, format: PlanFormat, analyzed: bool) -> ReadResult<bool>;
}

impl Probe for Conn {
    async fn accepts(&mut self, format: PlanFormat, analyzed: bool) -> ReadResult<bool> {
        // Use the editor's protocol without executing an analysis or reading a table.
        let prefix = format.prefix(analyzed).map_err(ReadError::InvalidQuery)?;
        match self.prep(format!("{prefix}\nSELECT 1")).await {
            Ok(statement) => {
                self.close(statement).await?;
                Ok(true)
            }
            // Syntax, grants and resource limits can vary independently of VERSION().
            Err(error) if !error.is_fatal() => Ok(false),
            Err(error) => Err(error.into()),
        }
    }
}

impl Capabilities {
    pub(super) async fn detect(connection: &mut Conn, engine: &str) -> ReadResult<Self> {
        negotiate(engine, connection).await
    }

    pub(super) fn format(self, analyzed: bool) -> Result<PlanFormat> {
        if analyzed {
            self.analyze.ok_or_else(|| {
                "실행 분석 지원을 확인하지 못했습니다. 서버 설정과 권한을 확인한 뒤 다시 연결하세요.".into()
            })
        } else {
            self.estimate.ok_or_else(|| {
                "실행 계획 지원을 확인하지 못했습니다. 서버 설정과 권한을 확인한 뒤 다시 연결하세요.".into()
            })
        }
    }
}

async fn negotiate(engine: &str, connection: &mut impl Probe) -> ReadResult<Capabilities> {
    use PlanFormat::{MariadbJson, MysqlJson, Tree};
    let preferred = match engine {
        "MariaDB" => MariadbJson,
        "MySQL" => Tree,
        _ => return Err(ReadError::Shape),
    };
    let estimate = if connection.accepts(preferred, false).await? {
        Some(preferred)
    } else if preferred == Tree && connection.accepts(MysqlJson, false).await? {
        Some(MysqlJson)
    } else {
        None
    };
    let analyze = connection
        .accepts(preferred, true)
        .await?
        .then_some(preferred);
    Ok(Capabilities { estimate, analyze })
}

#[cfg(test)]
mod tests {
    use super::{
        negotiate,
        PlanFormat::{self, *},
        Probe, ReadError, ReadResult,
    };

    #[derive(Default)]
    struct Server {
        supported: Vec<(PlanFormat, bool)>,
        probes: Vec<(PlanFormat, bool)>,
        broken: bool,
    }

    impl Probe for Server {
        async fn accepts(&mut self, format: PlanFormat, analyzed: bool) -> ReadResult<bool> {
            self.probes.push((format, analyzed));
            if self.broken {
                return Err(ReadError::Shape);
            }
            Ok(self.supported.contains(&(format, analyzed)))
        }
    }

    #[tokio::test]
    async fn mysql_tree_is_preferred_and_analyze_is_independent() {
        let mut server = Server {
            supported: vec![(Tree, false), (MysqlJson, false)],
            ..Server::default()
        };
        let caps = negotiate("MySQL", &mut server).await.ok().unwrap();
        assert_eq!(server.probes, [(Tree, false), (Tree, true)]);
        assert_eq!(caps.format(false).unwrap(), Tree);
        assert!(caps.format(true).is_err());
    }

    #[tokio::test]
    async fn mysql_json_fallback_never_substitutes_an_estimate_for_analysis() {
        let mut server = Server {
            supported: vec![(MysqlJson, false)],
            ..Server::default()
        };
        let caps = negotiate("MySQL", &mut server).await.ok().unwrap();
        assert_eq!(caps.format(false).unwrap(), MysqlJson);
        assert!(caps.format(true).is_err());
        assert_eq!(
            serde_json::to_value(caps).unwrap(),
            serde_json::json!({"estimate":"mysql_json", "analyze": null})
        );
    }

    #[tokio::test]
    async fn mariadb_uses_its_own_dialect_even_if_estimates_are_unavailable() {
        let mut server = Server {
            supported: vec![(MariadbJson, true)],
            ..Server::default()
        };
        let caps = negotiate("MariaDB", &mut server).await.ok().unwrap();
        assert_eq!(server.probes, [(MariadbJson, false), (MariadbJson, true)]);
        assert!(caps.format(false).is_err());
        assert_eq!(caps.format(true).unwrap(), MariadbJson);
        assert_eq!(
            serde_json::to_value(caps).unwrap(),
            serde_json::json!({"estimate": null, "analyze": "mariadb_json"})
        );
    }

    #[tokio::test]
    async fn missing_capabilities_do_not_mask_transport_failures() {
        let caps = negotiate("MySQL", &mut Server::default())
            .await
            .ok()
            .unwrap();
        assert!(caps.format(false).is_err());
        assert!(caps.format(true).is_err());
        let mut server = Server {
            broken: true,
            ..Server::default()
        };
        assert!(negotiate("MySQL", &mut server).await.is_err());
        assert_eq!(server.probes.len(), 1);
    }
}
