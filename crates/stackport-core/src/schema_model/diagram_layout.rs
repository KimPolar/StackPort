use crate::Result;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use uuid::Uuid;

#[derive(Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct ModelDiagramLayout {
    pub(crate) pages: Vec<NamedItem>,
    pub(crate) layers: Vec<Layer>,
    pub(crate) groups: Vec<Group>,
    pub(crate) nodes: Vec<Node>,
    pub(crate) notes: Vec<Note>,
}

#[derive(Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(crate) struct NamedItem {
    pub(crate) id: Uuid,
    pub(crate) name: String,
}

#[derive(Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(crate) struct Layer {
    pub(crate) id: Uuid,
    name: String,
    pub(crate) visible: bool,
}

#[derive(Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Color {
    Neutral,
    Teal,
    Blue,
    Amber,
    Rose,
}

#[derive(Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(crate) struct Group {
    pub(crate) id: Uuid,
    pub(crate) name: String,
    pub(crate) page: Uuid,
    pub(crate) color: Color,
}

#[derive(Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(crate) struct Node {
    pub(crate) entity: Uuid,
    pub(crate) page: Uuid,
    pub(crate) x: u32,
    pub(crate) y: u32,
    pub(crate) color: Color,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) layer: Option<Uuid>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) group: Option<Uuid>,
}

#[derive(Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(crate) struct Note {
    id: Uuid,
    pub(crate) page: Uuid,
    pub(crate) x: u32,
    pub(crate) y: u32,
    pub(crate) text: String,
    pub(crate) color: Color,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) layer: Option<Uuid>,
}

impl ModelDiagramLayout {
    pub(crate) fn validate(&self, entity_ids: impl IntoIterator<Item = Uuid>) -> Result<()> {
        let entities: HashSet<_> = entity_ids.into_iter().collect();
        if self.pages.is_empty()
            || self.pages.len() > 32
            || self.layers.len() > 32
            || self.groups.len() > 128
            || self.notes.len() > 256
            || self.nodes.len() > entities.len()
        {
            return Err("관계도 페이지·레이어·그룹·주석의 수를 확인하세요.".into());
        }

        fn names<'a>(items: impl Iterator<Item = (Uuid, &'a str)>) -> Result<HashSet<Uuid>> {
            let mut ids = HashSet::new();
            for (id, name) in items {
                if !ids.insert(id)
                    || name.trim().is_empty()
                    || name.chars().count() > 80
                    || name.chars().any(char::is_control)
                {
                    return Err("페이지·레이어·그룹 이름과 식별자를 확인하세요.".into());
                }
            }
            Ok(ids)
        }

        let pages = names(self.pages.iter().map(|page| (page.id, page.name.as_str())))?;
        let layers = names(
            self.layers
                .iter()
                .map(|layer| (layer.id, layer.name.as_str())),
        )?;
        names(
            self.groups
                .iter()
                .map(|group| (group.id, group.name.as_str())),
        )?;
        let groups: HashMap<_, _> = self
            .groups
            .iter()
            .map(|group| (group.id, group.page))
            .collect();
        if groups.values().any(|page| !pages.contains(page)) {
            return Err("그룹이 속한 페이지를 찾을 수 없습니다.".into());
        }
        let valid_position = |page: Uuid, layer: Option<Uuid>, x: u32, y: u32| {
            pages.contains(&page)
                && layer.is_none_or(|id| layers.contains(&id))
                && x <= 32_000
                && y <= 32_000
        };
        let mut placed = HashSet::new();
        for node in &self.nodes {
            if !entities.contains(&node.entity)
                || !placed.insert(node.entity)
                || !valid_position(node.page, node.layer, node.x, node.y)
                || node
                    .group
                    .is_some_and(|id| groups.get(&id) != Some(&node.page))
            {
                return Err("엔터티의 배치, 페이지, 레이어 또는 그룹을 확인하세요.".into());
            }
        }
        let mut notes = HashSet::new();
        for note in &self.notes {
            if !notes.insert(note.id)
                || !valid_position(note.page, note.layer, note.x, note.y)
                || note.text.chars().count() > 2048
                || note.text.contains('\0')
            {
                return Err(
                    "주석의 배치와 내용을 확인하세요. 주석은 2,048자까지 저장할 수 있습니다."
                        .into(),
                );
            }
        }
        Ok(())
    }
}
