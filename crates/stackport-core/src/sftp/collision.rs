use serde::Deserialize;

#[derive(Clone, Copy, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum SftpCollisionPolicy {
    #[default]
    Error,
    Skip,
    Rename,
}

pub(super) const NO_FREE_NAME: &str = "사용할 수 있는 새 파일 이름을 찾지 못했습니다.";

pub(super) fn alternative_names(name: &str) -> impl Iterator<Item = String> + '_ {
    let (stem, extension) = name
        .rfind('.')
        .filter(|&dot| dot != 0 && (2..=246).contains(&(name.len() - dot)))
        .map_or((name, ""), |dot| name.split_at(dot));
    (2..=101).map(move |number| {
        let suffix = format!(" ({number})");
        let mut end = stem.len().min(255 - suffix.len() - extension.len());
        while !stem.is_char_boundary(end) {
            end -= 1;
        }
        format!("{}{suffix}{extension}", &stem[..end])
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn alternatives_preserve_extensions_dotfiles_and_utf8_boundaries() {
        assert_eq!(
            alternative_names("보고서.tar.gz")
                .take(2)
                .collect::<Vec<_>>(),
            ["보고서.tar (2).gz", "보고서.tar (3).gz"]
        );
        assert_eq!(
            alternative_names(".env").next().as_deref(),
            Some(".env (2)")
        );
        let long = format!("{}.txt", "한".repeat(83));
        assert!(alternative_names(&long).all(|name| name.len() <= 255 && name.ends_with(".txt")));
    }
}
