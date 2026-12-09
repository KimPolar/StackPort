use crate::DatabaseFolderEngine;
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq, Hash)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum ConnectionProfileTarget {
    Database {
        engine: DatabaseFolderEngine,
        id: String,
    },
    Ssh {
        id: String,
    },
}

impl ConnectionProfileTarget {
    pub(crate) fn id(&self) -> &str {
        match self {
            Self::Database { id, .. } | Self::Ssh { id } => id,
        }
    }

    pub(crate) fn table(&self) -> (&'static str, &'static str, Option<&'static str>) {
        match self {
            Self::Database { engine, .. } => engine.table(),
            Self::Ssh { .. } => ("ssh_profiles", "NULL", None),
        }
    }
}
