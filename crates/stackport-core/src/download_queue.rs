use crate::Result;
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
};
use tokio::sync::Mutex as AsyncMutex;
use uuid::Uuid;

const MAX_QUEUES: usize = 8;

pub(crate) type DownloadQueue<T> = AsyncMutex<Option<T>>;

pub(crate) struct DownloadQueues<T>(Mutex<HashMap<String, Arc<DownloadQueue<T>>>>);

impl<T> Default for DownloadQueues<T> {
    fn default() -> Self {
        Self(Mutex::new(HashMap::new()))
    }
}

impl<T> DownloadQueues<T> {
    pub(crate) fn begin(&self) -> Result<String> {
        let mut queues = self
            .0
            .lock()
            .map_err(|_| "다운로드 대기열을 읽을 수 없습니다.")?;
        if queues.len() >= MAX_QUEUES {
            return Err("열려 있는 다운로드 대기열을 닫은 뒤 다시 시도하세요.".into());
        }
        let id = Uuid::new_v4().to_string();
        queues.insert(id.clone(), Arc::new(AsyncMutex::new(None)));
        Ok(id)
    }

    pub(crate) fn get(&self, id: &str) -> Result<Arc<DownloadQueue<T>>> {
        let queues = self
            .0
            .lock()
            .map_err(|_| "다운로드 대기열을 읽을 수 없습니다.")?;
        queues
            .get(id)
            .cloned()
            .ok_or_else(|| "다운로드 대기열이 닫혔습니다.".into())
    }

    pub(crate) fn close(&self, id: &str) {
        let entry = self.0.lock().ok().and_then(|mut queues| queues.remove(id));
        drop(entry);
    }

    pub(crate) fn clear(&self) {
        let entries = self
            .0
            .lock()
            .ok()
            .map(|mut queues| std::mem::take(&mut *queues));
        drop(entries);
    }
}
