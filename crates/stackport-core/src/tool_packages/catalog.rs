use crate::{local_file::valid_windows_filename, Result};
use semver::{Version, VersionReq};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Dependency {
    pub id: String,
    pub requirement: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Release {
    pub id: String,
    pub version: String,
    pub sha256: String,
    pub bytes: u64,
    pub dependencies: Vec<Dependency>,
    pub folder: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Catalog {
    pub active: Vec<Release>,
    pub previous: Vec<Release>,
}

fn valid_id(id: &str) -> bool {
    id.len() <= 48
        && id.as_bytes().first().is_some_and(u8::is_ascii_lowercase)
        && id
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'_' | b'-'))
        && valid_windows_filename(id)
        && !matches!(
            id,
            "cmd"
                | "powershell"
                | "pwsh"
                | "wsl"
                | "bash"
                | "sh"
                | "zsh"
                | "cscript"
                | "wscript"
                | "conhost"
                | "where"
                | "reg"
                | "rundll32"
                | "msiexec"
                | "schtasks"
                | "regsvr32"
                | "taskkill"
                | "tasklist"
        )
}

fn lower_hex(value: &str, length: usize) -> bool {
    value.len() == length
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
}

impl Release {
    fn checked_version(&self) -> Result<Version> {
        if !valid_id(&self.id) {
            return Err("명령 이름은 영문 소문자로 시작하는 48자 이내의 소문자, 숫자, 밑줄, 하이픈을 사용하세요. 시스템 예약 이름은 사용할 수 없습니다.".into());
        }
        if self.bytes == 0 || !lower_hex(&self.sha256, 64) {
            return Err("도구 파일의 크기와 SHA-256을 확인하세요.".into());
        }
        // Installation folders must be distinct, lowercase, simple-form UUID v4s.
        if !lower_hex(&self.folder, 32)
            || self.folder.as_bytes()[12] != b'4'
            || !matches!(self.folder.as_bytes()[16], b'8' | b'9' | b'a' | b'b')
        {
            return Err("도구 설치 폴더 식별자를 확인하세요.".into());
        }
        Version::parse(&self.version)
            .map_err(|_| "버전을 1.2.3과 같은 SemVer 형식으로 입력하세요.".into())
    }
}

impl Catalog {
    pub fn validate(&self) -> Result<()> {
        self.index().map(drop)
    }

    fn index(&self) -> Result<HashMap<&str, usize>> {
        let mut active = HashMap::new();
        let mut versions = Vec::new();
        for (i, release) in self.active.iter().enumerate() {
            versions.push(release.checked_version()?);
            if active.insert(release.id.as_str(), i).is_some() {
                return Err("같은 명령 이름으로 두 가지 버전을 사용할 수 없습니다.".into());
            }
        }
        let mut previous = HashSet::new();
        for release in &self.previous {
            let version = release.checked_version()?;
            let &i = active
                .get(release.id.as_str())
                .ok_or("보관 버전에 해당하는 도구가 없습니다.")?;
            if !previous.insert(&release.id) || versions[i].cmp_precedence(&version).is_eq() {
                return Err("보관 버전이 중복되거나 사용 중인 버전과 같습니다.".into());
            }
        }

        let mut folders = HashSet::new();
        let mut incoming = vec![0usize; self.active.len()];
        for (pos, release) in self.active.iter().chain(&self.previous).enumerate() {
            if !folders.insert(&release.folder) {
                return Err("설치 폴더가 다른 도구 또는 버전과 겹칩니다.".into());
            }
            let mut direct = HashSet::new();
            for dep in &release.dependencies {
                if !valid_id(&dep.id) || dep.id == release.id || !direct.insert(&dep.id) {
                    return Err("의존 도구의 명령 이름, 중복 또는 자기 참조를 확인하세요.".into());
                }
                let requirement = VersionReq::parse(&dep.requirement)
                    .map_err(|_| "의존 버전 범위를 ^1.2 또는 >=1.0, <2.0 형식으로 지정하세요.")?;
                // A dormant release does not pin other tools. Recheck all
                // dependencies when rolling it back into the active set.
                if pos >= self.active.len() {
                    continue;
                }
                let &i = active.get(dep.id.as_str()).ok_or_else(|| {
                    format!("{}에 필요한 도구 {}가 없습니다.", release.id, dep.id)
                })?;
                if !requirement.matches(&versions[i]) {
                    return Err(format!(
                        "{}에는 {} {} 버전이 필요합니다. 현재 버전은 {}입니다.",
                        release.id, dep.id, requirement, versions[i]
                    ));
                }
                incoming[i] += 1;
            }
        }

        // Iterative topological check also handles deep dependency chains.
        let mut roots: Vec<_> = (0..incoming.len()).filter(|&i| incoming[i] == 0).collect();
        while let Some(i) = roots.pop() {
            for dep in &self.active[i].dependencies {
                let j = active[dep.id.as_str()];
                incoming[j] -= 1;
                if incoming[j] == 0 {
                    roots.push(j);
                }
            }
        }
        if incoming.iter().any(|&count| count != 0) {
            return Err("도구 간 순환 의존성이 있습니다.".into());
        }
        Ok(active)
    }

    fn change<T>(&mut self, edit: impl FnOnce(&mut Self) -> Result<T>) -> Result<T> {
        self.validate()?;
        let mut next = self.clone();
        let result = edit(&mut next)?;
        next.validate()?;
        *self = next;
        Ok(result)
    }

    pub fn install(&mut self, new_release: Release) -> Result<Option<Release>> {
        self.change(move |next| {
            let version = new_release.checked_version()?;
            // A retired folder may be deleted immediately after publishing.
            if next
                .active
                .iter()
                .chain(&next.previous)
                .any(|r| r.folder == new_release.folder)
            {
                return Err("이미 사용 중인 도구 설치 폴더입니다.".into());
            }
            let Some(current) = next.active.iter_mut().find(|r| r.id == new_release.id) else {
                next.active.push(new_release);
                return Ok(None);
            };
            if !version.cmp_precedence(&current.checked_version()?).is_gt() {
                return Err(format!(
                    "사용 중인 {} 버전보다 높은 버전을 지정하세요.",
                    current.version
                ));
            }
            let old = std::mem::replace(current, new_release);
            if let Some(saved) = next.previous.iter_mut().find(|r| r.id == old.id) {
                Ok(Some(std::mem::replace(saved, old)))
            } else {
                next.previous.push(old);
                Ok(None)
            }
        })
    }

    pub fn rollback(&mut self, id: &str) -> Result<()> {
        self.change(|next| {
            let current = next
                .active
                .iter_mut()
                .find(|r| r.id == id)
                .ok_or("설치된 도구를 찾을 수 없습니다.")?;
            let saved = next
                .previous
                .iter_mut()
                .find(|r| r.id == id)
                .ok_or("전환할 보관 버전이 없습니다.")?;
            std::mem::swap(current, saved);
            Ok(())
        })
    }

    pub fn remove(&mut self, id: &str) -> Result<Vec<Release>> {
        self.change(|next| {
            let index = next
                .active
                .iter()
                .position(|r| r.id == id)
                .ok_or("삭제할 도구를 찾을 수 없습니다.")?;
            let mut removed = vec![next.active.remove(index)];
            if let Some(index) = next.previous.iter().position(|r| r.id == id) {
                removed.push(next.previous.remove(index));
            }
            Ok(removed)
        })
    }

    pub fn resolve(&self, ids: &[String]) -> Result<Vec<Release>> {
        let index = self.index()?;
        let mut seen = HashSet::new();
        let mut order = Vec::new();
        // Preserve explicit PATH order ahead of implicitly selected dependencies.
        for id in ids {
            let &i = index
                .get(id.as_str())
                .ok_or("선택한 도구가 설치되어 있지 않습니다.")?;
            if seen.insert(i) {
                order.push(i);
            }
        }
        let mut cursor = 0;
        while cursor < order.len() {
            for dep in &self.active[order[cursor]].dependencies {
                let i = index[dep.id.as_str()];
                if seen.insert(i) {
                    order.push(i);
                }
            }
            cursor += 1;
        }
        Ok(order.into_iter().map(|i| self.active[i].clone()).collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn package(id: &str, version: &str, deps: &[(&str, &str)]) -> Release {
        Release {
            id: id.into(),
            version: version.into(),
            sha256: "ae".repeat(32),
            bytes: 123,
            folder: uuid::Uuid::new_v4().simple().to_string(),
            dependencies: deps
                .iter()
                .map(|(id, requirement)| Dependency {
                    id: id.to_string(),
                    requirement: requirement.to_string(),
                })
                .collect(),
        }
    }

    #[test]
    fn upgrade_keeps_one_backup_and_version_switch_is_reversible() {
        let mut catalog = Catalog::default();
        let beta = package("demo-tool_2", "1.0.0-beta.1", &[]);
        let stable = package("demo-tool_2", "1.0.0", &[]);
        let next = package("demo-tool_2", "1.2.3+build.17", &[]);
        assert_eq!(catalog.install(beta.clone()).unwrap(), None);
        assert!(catalog.rollback("demo-tool_2").is_err());
        assert_eq!(catalog.install(stable.clone()).unwrap(), None);
        let mut reused = next.clone();
        reused.folder = beta.folder.clone();
        assert!(catalog.install(reused).is_err());
        assert_eq!(catalog.install(next.clone()).unwrap(), Some(beta));
        let before = catalog.clone();
        for version in ["1.0.0", "1.2.3", "1.2.3+build.18"] {
            assert!(catalog
                .install(package("demo-tool_2", version, &[]))
                .is_err());
            assert_eq!(catalog, before);
        }
        catalog.rollback("demo-tool_2").unwrap();
        assert_eq!(catalog.active, [stable.clone()]);
        catalog.rollback("demo-tool_2").unwrap();
        assert_eq!(catalog, before);
        assert_eq!(catalog.remove("demo-tool_2").unwrap(), [next, stable]);
        assert_eq!(catalog, Catalog::default());
    }

    #[test]
    fn resolves_explicit_names_before_shared_transitive_dependencies() {
        let mut catalog = Catalog::default();
        let base = package("base", "1.5.0", &[]);
        let mid = package("mid", "3.0.0", &[("base", ">=1.3, <2")]);
        let top = package("top", "1.0.0", &[("mid", "^3")]);
        let extra = package("extra", "1.0.0", &[("mid", "=3.0.0"), ("base", "~1.5")]);
        for item in [&base, &mid, &top, &extra] {
            catalog.install(item.clone()).unwrap();
        }
        assert_eq!(
            catalog
                .resolve(&["top".into(), "extra".into(), "top".into()])
                .unwrap(),
            [top, extra, mid, base]
        );
        assert!(catalog.resolve(&[]).unwrap().is_empty());
        assert!(catalog.resolve(&["missing".into()]).is_err());
    }

    #[test]
    fn rejects_graph_changes_atomically_including_reverse_dependencies() {
        let mut catalog = Catalog::default();
        let dependent = package("client", "1.0.0", &[("lib", "^1.1")]);
        assert!(catalog.install(dependent.clone()).is_err());
        catalog.install(package("lib", "1.0.0", &[])).unwrap();
        assert!(catalog.install(dependent.clone()).is_err());
        catalog.install(package("lib", "1.1.0", &[])).unwrap();
        catalog.install(dependent).unwrap();
        let before = catalog.clone();
        assert!(catalog.rollback("lib").is_err());
        assert!(catalog.remove("lib").is_err());
        assert!(catalog.install(package("lib", "2.0.0", &[])).is_err());
        assert!(catalog
            .install(package("lib", "1.2.0", &[("client", "*")]))
            .is_err());
        assert_eq!(catalog, before);
        catalog.install(package("client", "2.0.0", &[])).unwrap();
        catalog.remove("lib").unwrap();
        assert!(catalog.rollback("client").is_err());
        assert_eq!(catalog.active[0].version, "2.0.0");
    }

    #[test]
    fn validates_untrusted_names_paths_and_dependency_metadata() {
        let mut catalog = Catalog::default();
        for name in [
            "",
            "_name",
            "Tool",
            "x.exe",
            "..",
            "x/y",
            "a\\b",
            "a:b",
            "con",
            "lpt5",
            "com1",
            "nul",
            "cmd",
            "powershell",
            "reg",
            "where",
            "msiexec",
            "wsl",
            "sh",
            "bash",
            &"a".repeat(49),
        ] {
            assert!(
                catalog.install(package(name, "1.0.0", &[])).is_err(),
                "{name}"
            );
        }
        let sample = package("test", "1.0.0", &[]);
        for bad in [
            Release {
                sha256: "q".repeat(64),
                ..sample.clone()
            },
            Release {
                folder: "../outside".into(),
                ..sample.clone()
            },
            Release {
                folder: "0".repeat(32),
                ..sample.clone()
            },
            Release {
                bytes: 0,
                ..sample.clone()
            },
            package("test", "SP-PRIVATE", &[]),
            package("test", "1.0.0", &[("test", "*")]),
            package("test", "1.0.0", &[("base", "SP-PRIVATE")]),
        ] {
            assert!(!catalog.install(bad).unwrap_err().contains("SP-PRIVATE"));
            assert!(catalog.active.is_empty());
        }
        let mut unexpected = serde_json::to_value(&sample).unwrap();
        unexpected["path"] = "outside".into();
        assert!(serde_json::from_value::<Release>(unexpected).is_err());
        catalog.active.push(sample.clone());
        assert!(catalog
            .install(package("double", "1.0.0", &[("test", "*"), ("test", "^1")]))
            .is_err());
        catalog.previous.push(Release {
            version: "0.1.0".into(),
            ..sample
        });
        assert!(catalog.validate().is_err());
        assert!(catalog.resolve(&[]).is_err());
    }
}
