//! Reading release names: `Batman (2016) 001 (2016) (Digital) (Zone-Empire).cbz`.
//!
//! A name is a title, then numbers, then tags, and any of the three can look like another:
//! "Blade Runner 2049 001", "1984", "Digital Fortress". So a name is best read by someone who
//! knows which titles to expect. [`read_as`] is given them. [`parse_release`] is not, and gives
//! its best guess.

use std::collections::BTreeSet;

use crate::{
    rules::title::{fold, is_article, is_silent, key, key_of, same_person, words},
    types::EditionKind,
};

/// Bare four-digit numbers in this range are years.
const YEARS: std::ops::RangeInclusive<f64> = 1900.0..=2039.0;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum FileFormat {
    Epub,
    Pdf,
    Cbz,
    Cbr,
    Mobi,
    Azw3,
    /// An optional document variant, usable only alongside a readable format.
    Document,
    /// A plain archive. What is inside is unknown.
    Archive,
    /// A document or recording Readwan does not open.
    Other,
    /// A program or disk image. Never a book.
    Executable,
}

// Scene scan modes (1080p) and episode coordinates (S01E02).
fn video_tag(word: &str) -> bool {
    word.strip_suffix(['p', 'i'])
        .is_some_and(|n| n.parse::<u16>().is_ok_and(|h| h >= 240))
        || word
            .strip_prefix('s')
            .and_then(|s| s.split_once('e'))
            .is_some_and(|(season, episode)| {
                season.parse::<u16>().is_ok() && episode.parse::<u16>().is_ok()
            })
}

// A PAR2 recovery volume can be listed without the final .par2 extension.
fn recovery_volume(word: &str) -> bool {
    word.strip_prefix("vol")
        .and_then(|tail| tail.split_once('+'))
        .is_some_and(|(start, count)| start.parse::<u32>().is_ok() && count.parse::<u32>().is_ok())
}

impl FileFormat {
    fn from_word(word: &str) -> Option<Self> {
        Some(match word {
            "epub" | "epub3" => Self::Epub,
            "pdf" => Self::Pdf,
            "cbz" => Self::Cbz,
            "cbr" => Self::Cbr,
            "cb7" | "cbt" => Self::Document,
            "mobi" => Self::Mobi,
            "azw" | "azw3" | "kfx" => Self::Azw3,
            "fb2" | "djvu" | "lit" | "lrf" | "rtf" | "docx" => Self::Document,
            "bd" | "anime" => Self::Other,
            _ if Self::container(word, false) == Some(Self::Other) || video_tag(word) => {
                Self::Other
            }
            _ => return None,
        })
    }

    // One classification for transport tags and physical file extensions.
    fn container(word: &str, tagged: bool) -> Option<Self> {
        Some(match word {
            // Extensions that can be ordinary words need a suffix or tag boundary.
            "bat" | "com" | "jar" | "sh" | "app" | "run" | "bin" | "command" | "py" | "deb"
                if tagged =>
            {
                Self::Executable
            }
            "ape" | "wave" | "au" | "mid" | "ra" | "rm" | "par" | "opus" | "aa" | "ram" | "rv"
                if tagged =>
            {
                Self::Other
            }
            "exe" | "scr" | "cmd" | "msi" | "msp" | "msix" | "vbs" | "vbe" | "js" | "jse"
            | "ps1" | "lnk" | "iso" | "img" | "dmg" | "apk" | "hta" | "pif" | "dll" | "cpl"
            | "wsf" | "wsh" | "appimage" | "appx" | "pkg" | "psm1" | "reg" | "rpm" => {
                Self::Executable
            }
            // Audio streams, recordings and playlists.
            "aac" | "ac3" | "eac3" | "dts" | "flac" | "mp3" | "mp2" | "m4a" | "m4b" | "m4p"
            | "mka" | "ogg" | "oga" | "wma" | "aiff" | "aif" | "aifc" | "alac" | "wv" | "amr"
            | "caf" | "midi" | "mpc" | "spx" | "dsf" | "dff" | "m3u" | "m3u8" | "pls" | "weba"
            | "aacp" | "aax" | "aaxc" | "m4r" | "mpa" | "mpga" | "mp1" | "adts" | "tta" | "w64"
            | "dsd" | "f4a" | "f4b" | "wav" => Self::Other,
            // Video streams and containers.
            "mkv" | "mp4" | "avi" | "mov" | "m4v" | "wmv" | "ts" | "webm" | "ogv" | "ogm"
            | "mpeg" | "mpg" | "mpe" | "m2v" | "mpv" | "flv" | "f4v" | "vob" | "m2ts" | "mts"
            | "m2t" | "divx" | "xvid" | "3gp" | "3g2" | "3gpp" | "rmvb" | "asf" | "qt" | "mxf"
            | "mks" | "m4s" | "avchd" | "ogx" | "3gpp2" | "m1v" | "mp4v" | "mjpeg" | "mjpg"
            | "vro" | "asx" | "yuv" => Self::Other,
            _ if recovery_volume(word) => Self::Other,
            "par2" | "par3" | "audiobook" | "bluray" | "bdrip" | "hevc" | "x264" | "x265" => {
                Self::Other
            }
            _ => return None,
        })
    }

    fn from_extension(extension: &str) -> Option<Self> {
        Some(match extension {
            "zip" | "rar" | "7z" | "tar" | "gz" => Self::Archive,
            // On its own this is a page list. Inside a comic archive it is where the panels are.
            "txt" | "doc" | "html" | "acbf" => Self::Other,
            // A physical file in an unsupported format is not a list of alternatives.
            word => match Self::container(word, true).or_else(|| Self::from_word(word))? {
                Self::Document => Self::Other,
                format => format,
            },
        })
    }

    /// Whether Readwan can open it.
    pub fn is_readable(self) -> bool {
        matches!(self, Self::Epub | Self::Pdf | Self::Cbz | Self::Cbr)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Hint {
    /// Carries the place of every panel, for reading a page panel by panel.
    Panels,
    /// Sold as a file, or taken straight from one.
    Digital,
    HighQuality,
    LowQuality,
    WebRip,
    Scan,
    Ocr,
    /// Vertical strip pages.
    Strip,
    /// Not translated.
    Raw,
    ProseEdition,
    IllustratedEdition,
    /// Locked, encrypted or behind a password.
    Protected,
    /// A sample or preview, not the whole thing.
    Sample,
}

/// One number or a run of them, as written.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Numbers {
    pub start: f64,
    pub end: f64,
    /// How many digits the first one was written with, zeros included.
    pub digits: usize,
}

impl Numbers {
    pub fn is_run(&self) -> bool {
        self.start < self.end
    }
}

/// What a release name says.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Release {
    /// Folded words, separated by spaces.
    pub title: String,
    /// The year written before the number, which names the series: `Batman (2016) 050`.
    pub series_year: Option<u16>,
    /// The year written after the number, or where there is no number.
    pub release_year: Option<u16>,
    pub volume: Option<Numbers>,
    pub chapter: Option<Numbers>,
    pub issue: Option<Numbers>,
    /// A number nothing explains: `Batman 001`.
    pub bare: Option<Numbers>,
    /// Numbers in qualifiers, including runs that cannot override an explicit serial unit.
    pub grouped_numbers: Vec<Numbers>,
    /// It says it is an omnibus, a trade paperback, a hardcover or a tankobon.
    pub collection: Option<EditionKind>,
    /// A set of works, independent of its binding or any later format tag.
    pub bundle: bool,
    pub formats: Vec<FileFormat>,
    /// Two-letter codes.
    pub languages: Vec<&'static str>,
    pub hints: BTreeSet<Hint>,
    /// Page height, when it is given.
    pub pixels: Option<u32>,
    /// One of the expected creators is named.
    pub names_creator: bool,
}

impl Release {
    pub(super) fn specifies_units(&self) -> bool {
        self.collection.is_some() || !self.grouped_numbers.is_empty() || self.has_number()
    }

    pub(crate) fn is_collection(&self) -> bool {
        self.bundle
            || [self.volume, self.chapter, self.issue, self.bare]
                .iter()
                .flatten()
                .chain(&self.grouped_numbers)
                .any(Numbers::is_run)
    }

    fn has_number(&self) -> bool {
        [self.volume, self.chapter, self.issue, self.bare]
            .iter()
            .any(Option::is_some)
    }
}

/// The two-letter code for a language, from its English name, its two- or three-letter code or
/// what releases call it.
pub fn language(word: &str) -> Option<&'static str> {
    Some(match word {
        "en" | "eng" | "english" => "en",
        "ja" | "jp" | "jap" | "jpn" | "japanese" => "ja",
        "ko" | "kr" | "kor" | "korean" => "ko",
        "zh" | "cn" | "chi" | "zho" | "chinese" => "zh",
        "fr" | "fre" | "fra" | "french" => "fr",
        "de" | "ger" | "deu" | "german" => "de",
        "es" | "spa" | "spanish" | "espanol" => "es",
        "it" | "ita" | "italian" => "it",
        "pt" | "por" | "portuguese" => "pt",
        "nl" | "dut" | "nld" | "dutch" => "nl",
        "pl" | "pol" | "polish" => "pl",
        "ru" | "rus" | "russian" => "ru",
        "sv" | "swe" | "swedish" => "sv",
        "tr" | "tur" | "turkish" => "tr",
        "vi" | "vie" | "vietnamese" => "vi",
        "id" | "ind" | "indonesian" => "id",
        _ => return None,
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Gap {
    Space,
    /// A dash with nothing around it: `v01-v03`, `EPUB-GROUP`.
    Hyphen,
    /// A dash with space around it: `Batman - 001`.
    Dash,
}

#[derive(Debug, Clone)]
struct Token {
    text: String,
    /// What parts it from the token before.
    gap: Gap,
    /// A closed qualifier separates title fields, but can also carry a tight -GROUP.
    attached_to_group: bool,
    dotted: bool,
    comma: bool,
    /// Written with a `#`.
    hash: bool,
    /// Which pair of brackets it is in. 0 is outside all of them.
    group: usize,
    at: usize,
}

impl AsRef<str> for Token {
    fn as_ref(&self) -> &str {
        &self.text
    }
}

fn is_dash(c: char) -> bool {
    matches!(c, '-' | '~' | '\u{2010}'..='\u{2015}')
}

/// Whether the point at `i` is a decimal point, as in `10.5`, and not a separator, as in
/// `Batman.001.2016`.
fn is_decimal_point(chars: &[char], i: usize) -> bool {
    let is_digit = |c: &&char| c.is_ascii_digit();
    let before = chars[..i].iter().rev().take_while(is_digit).count();
    let after = chars[i + 1..].iter().take_while(is_digit).count();
    let ends = chars
        .get(i + 1 + after)
        .is_none_or(|c| !c.is_alphanumeric());
    let year = before == 4 && matches!(chars[i - 4..i - 2], ['1', '9'] | ['2', '0']);
    before > 0 && !year && matches!(after, 1 | 2) && ends
}

fn tokens(name: &str) -> Vec<Token> {
    let mut chars: Vec<char> = Vec::new();
    let mut rest = name.chars().peekable();
    while let Some(c) = rest.next() {
        // `v01c001` is a volume and a chapter.
        let glued = matches!(c, 'c' | 'C')
            && chars.last().is_some_and(char::is_ascii_digit)
            && rest.peek().is_some_and(char::is_ascii_digit);
        chars.extend(glued.then_some(' ').into_iter().chain([c]));
    }
    let mut tokens: Vec<Token> = Vec::new();
    let mut text = String::new();
    let (mut dash, mut space, mut hash) = (false, false, false);
    let mut comma = false;
    let mut dotted = false;
    let mut attached_to_group = false;
    let (mut group, mut groups) = (0, 0);
    let mut parents = Vec::new();
    for i in 0..=chars.len() {
        let c = chars.get(i).copied().unwrap_or(' ');
        if is_silent(c) {
            continue;
        }
        // Keep the two numbers of a PAR2 recovery suffix in one token.
        let recovery_plus = c == '+'
            && text
                .strip_prefix("vol")
                .is_some_and(|n| n.parse::<u32>().is_ok())
            && chars.get(i + 1).is_some_and(char::is_ascii_digit);
        if c.is_alphanumeric() || recovery_plus || (c == '.' && is_decimal_point(&chars, i)) {
            text.extend(fold(c));
            continue;
        }
        if !text.is_empty() {
            let gap = match (dash, space) {
                (false, _) => Gap::Space,
                (true, false) => Gap::Hyphen,
                (true, true) => Gap::Dash,
            };
            tokens.push(Token {
                text: std::mem::take(&mut text),
                gap,
                attached_to_group,
                dotted,
                comma,
                hash,
                group,
                at: tokens.len(),
            });
            (dash, space, hash) = (false, false, false);
            comma = false;
            dotted = false;
            attached_to_group = false;
        }
        match c {
            '(' | '[' | '{' => {
                parents.push(group);
                groups += 1;
                group = groups;
                space = true;
            }
            ')' | ']' | '}' => {
                group = parents.pop().unwrap_or(0);
                space = true;
                attached_to_group = matches!(&chars[i + 1..], [dash, next, ..]
                    if is_dash(*dash) && next.is_alphanumeric());
            }
            '#' => hash = true,
            ',' => {
                comma = true;
                space = true;
            }
            '&' => tokens.push(Token {
                text: "and".into(),
                gap: Gap::Space,
                attached_to_group: false,
                dotted: false,
                comma: false,
                hash: false,
                group,
                at: tokens.len(),
            }),
            '.' if chars.get(i + 1) == Some(&'.') => dash = true,
            '.' => {
                dotted = true;
                space = true;
            }
            c if is_dash(c) => dash = true,
            _ => space = true,
        }
    }
    tokens
}

/// `12`, `001` or `10.5`. Longer numbers are ISBNs, dates or ids, and `5.0` is a version.
fn number(text: &str) -> Option<Numbers> {
    let whole = text.split_once('.').map_or(text, |(whole, _)| whole);
    let digits = whole.len();
    let plain = digits <= 4
        && !text.ends_with(".0")
        && text.chars().all(|c| c.is_ascii_digit() || c == '.');
    let start = text.parse().ok().filter(|_| plain)?;
    Some(Numbers {
        start,
        end: start,
        digits,
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Unit {
    Volume,
    Chapter,
    Issue,
}

impl Unit {
    const WORDS: [(&'static str, Self); 19] = [
        ("books", Self::Volume),
        ("book", Self::Volume),
        ("volumes", Self::Volume),
        ("volume", Self::Volume),
        ("vols", Self::Volume),
        ("vol", Self::Volume),
        ("v", Self::Volume),
        ("chapters", Self::Chapter),
        ("chapter", Self::Chapter),
        ("chap", Self::Chapter),
        ("ch", Self::Chapter),
        ("c", Self::Chapter),
        ("episodes", Self::Chapter),
        ("episode", Self::Chapter),
        ("eps", Self::Chapter),
        ("ep", Self::Chapter),
        ("issues", Self::Issue),
        ("issue", Self::Issue),
        ("no", Self::Issue),
    ];
}

/// `v01` or `ch10.5` in one token.
fn marked(text: &str) -> Option<(Unit, Numbers)> {
    // A second version is written straight after the number: `c1044v2`.
    let digits = text.find(|c: char| c.is_ascii_digit())?;
    let end = text[digits..].find('v').map_or(text.len(), |v| digits + v);
    let (_, unit) = *Unit::WORDS
        .iter()
        .find(|(word, _)| *word == &text[..digits])?;
    Some((unit, number(&text[digits..end])?))
}

fn marked_unit(tokens: &[Token], i: usize) -> Option<(Unit, Numbers, usize)> {
    let token = tokens.get(i)?;
    if token.hash {
        return Some((Unit::Issue, number(&token.text)?, 1));
    }
    if let Some((unit, numbers)) = marked(&token.text) {
        return Some((unit, numbers, 1));
    }
    // A lone "V" or "C" is a word of the title.
    let (_, unit) = Unit::WORDS
        .iter()
        .find(|(word, _)| *word == token.text && word.len() > 1)?;
    let next = tokens.get(i + 1).filter(|next| next.group == token.group)?;
    Some((*unit, number(&next.text)?, 2))
}

/// Read both endpoints with the same grammar, whether the unit is marked or bare.
/// A pair joined by "and" only proves consecutive coverage when it is adjacent.
fn numbered(tokens: &[Token], i: usize) -> Option<(Option<Unit>, Numbers, usize)> {
    let token = &tokens[i];
    if in_one(&tokens[i..]) {
        return None;
    }
    let (unit, mut numbers, taken) = match marked_unit(tokens, i) {
        Some((unit, n, len)) => (Some(unit), n, len),
        None => (None, number(&token.text)?, 1),
    };
    let same_group = |at: usize| tokens.get(at).filter(|t| t.group == token.group);
    let Some(next) = same_group(i + taken) else {
        return Some((unit, numbers, taken));
    };
    let connector = matches!(next.text.as_str(), "to" | "and");
    let at = i + taken + usize::from(connector);
    if unit.is_none()
        && next.text == "of"
        && same_group(i + 2).is_some_and(|n| number(&n.text).is_some())
    {
        return Some((unit, numbers, 3));
    }
    if (connector || next.gap != Gap::Space)
        && let Some(end) = same_group(at)
    {
        let last = match marked_unit(tokens, at) {
            Some((same, last, len)) if Some(same) == unit => Some((last, len)),
            Some(_) => None,
            None => {
                // "Vol. 1 - 100 Days" starts a subtitle, not a hundred-volume run.
                let ends = connector
                    || next.gap == Gap::Hyphen
                    || token.group != 0
                    || at + 1 == tokens.len()
                    || tag(tokens, at + 1).is_some();
                number(&end.text)
                    .filter(|n| ends && (!is_year(n) || is_year(&numbers)))
                    .map(|n| (n, 1))
            }
        };
        if let Some((last, len)) = last
            && (last.start > numbers.start || unit.is_some() && last.start == numbers.start)
            && (next.text != "and" || last.start == numbers.start + 1.0)
        {
            numbers.end = last.start;
            return Some((unit, numbers, at + len - i));
        }
    }
    Some((unit, numbers, taken))
}

fn is_year(numbers: &Numbers) -> bool {
    numbers.digits == 4 && YEARS.contains(&numbers.start) && numbers.start.fract() == 0.0
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Tag {
    Format(FileFormat),
    Language(&'static str),
    Hint(Hint),
    Collection(EditionKind),
    Bundle(EditionKind),
    Pixels(u32),
    /// A publication medium or scene edition, independent of the container.
    Edition,
    /// Says nothing that matters here.
    Noise,
}

fn in_one(tokens: &[Token]) -> bool {
    matches!(tokens, [n, middle, one, ..] if middle.text == "in" && one.text == "1"
        && n.text.parse::<u16>().is_ok_and(|v| v >= 2))
}

/// The tag that starts at `i`, and how many tokens it takes.
fn tag(tokens: &[Token], i: usize) -> Option<(Tag, usize)> {
    if in_one(&tokens[i..]) {
        return Some((Tag::Bundle(EditionKind::Omnibus), 3));
    }
    let word = tokens[i].text.as_str();
    let next = tokens
        .get(i + 1)
        .filter(|next| next.group == tokens[i].group)
        .map_or("", |next| &next.text);
    // An article can introduce an edition tag, but cannot hide a subtitle.
    if is_article(word)
        && matches!(
            one_word_tag(next),
            Some(
                Tag::Noise
                    | Tag::Edition
                    | Tag::Hint(Hint::ProseEdition | Hint::IllustratedEdition)
            )
        )
        && tokens
            .get(i + 2)
            .is_some_and(|t| t.group == tokens[i].group && t.text == "edition")
    {
        return Some((Tag::Noise, 3));
    }
    let two = match (word, next) {
        ("study", "guide" | "guides") | ("cliffs", "notes") => Tag::Hint(Hint::Sample),
        ("web", "rip") => Tag::Hint(Hint::WebRip),
        ("web", "dl") => Tag::Hint(Hint::Digital),
        ("high", "quality" | "res") => Tag::Hint(Hint::HighQuality),
        ("low", "quality" | "res") => Tag::Hint(Hint::LowQuality),
        ("long", "strip") => Tag::Hint(Hint::Strip),
        ("paper", "scan" | "scans") => Tag::Hint(Hint::Scan),
        ("guided" | "panel", "view") => Tag::Hint(Hint::Panels),
        ("panel", "annotated" | "data" | "metadata") => Tag::Hint(Hint::Panels),
        ("no" | "without", "panels") => Tag::Noise,
        // Outside brackets it is a word like any other: "Broken Panels 001".
        ("panels", _) if tokens[i].group != 0 => return Some((Tag::Hint(Hint::Panels), 1)),
        ("box", "set") | ("complete", "series") => Tag::Bundle(EditionKind::Omnibus),
        ("trade", "paperback") => Tag::Collection(EditionKind::Tpb),
        ("drm", "free") | ("no", "drm") => Tag::Noise,
        ("a", "novel") => Tag::Hint(Hint::ProseEdition),
        _ => return one_word_tag(word).map(|tag| (tag, 1)),
    };
    Some((two, 2))
}

fn one_word_tag(word: &str) -> Option<Tag> {
    if let Some(format) = FileFormat::from_word(word) {
        return Some(Tag::Format(format));
    }
    if let Some(code) = language(word).filter(|_| word.len() > 2) {
        return Some(Tag::Language(code));
    }
    // `1920px` or `1280x1920`.
    let height = word
        .strip_suffix("px")
        .or_else(|| word.split_once('x').map(|(_, height)| height));
    if let Some(height) = height
        .and_then(|height| height.parse().ok())
        .filter(|height| *height >= 300)
    {
        return Some(Tag::Pixels(height));
    }
    let ordinal = word.trim_start_matches(|c: char| c.is_ascii_digit());
    if ordinal.len() < word.len() && matches!(ordinal, "st" | "nd" | "rd" | "th") {
        return Some(Tag::Noise);
    }
    let isbn = matches!(word.len(), 10 | 13) && word.chars().all(|c| c.is_ascii_digit());
    Some(match word {
        "digital" | "digitalhd" | "comixology" | "retail" | "official" => Tag::Hint(Hint::Digital),
        "hq" | "hd" | "uhd" => Tag::Hint(Hint::HighQuality),
        "lq" | "compressed" => Tag::Hint(Hint::LowQuality),
        "webrip" => Tag::Hint(Hint::WebRip),
        "scan" | "scans" | "scanned" | "paperscan" | "c2c" => Tag::Hint(Hint::Scan),
        "guidedview" | "panelview" | "acbf" => Tag::Hint(Hint::Panels),
        "ocr" => Tag::Hint(Hint::Ocr),
        "webtoon" | "vertical" | "longstrip" => Tag::Hint(Hint::Strip),
        "raw" | "raws" | "untranslated" => Tag::Hint(Hint::Raw),
        "drm" | "encrypted" | "password" | "passworded" | "protected" => Tag::Hint(Hint::Protected),
        "sample" | "preview" | "excerpt" | "summary" | "summaries" | "cliffsnotes" | "ashcan"
        | "solicitation" | "solicitations" => Tag::Hint(Hint::Sample),
        "omnibus" | "deluxe" | "compendium" | "trilogy" | "boxset" => {
            Tag::Bundle(EditionKind::Omnibus)
        }
        "tpb" => Tag::Collection(EditionKind::Tpb),
        "collection" | "collected" => Tag::Bundle(EditionKind::Tpb),
        "hardcover" | "hardback" | "hc" => Tag::Collection(EditionKind::Hardcover),
        "tankobon" | "tankoubon" => Tag::Collection(EditionKind::Tankobon),
        "ebook" | "ebooks" | "hybrid" => Tag::Edition,
        "comic" | "comics" | "manga" | "manhwa" => Tag::Hint(Hint::IllustratedEdition),
        "novel" => Tag::Hint(Hint::ProseEdition),
        "unabridged" | "edition" | "anniversary" | "illustrated" | "revised" | "updated"
        | "repack" | "proper" | "fixed" | "complete" | "drmfree" | "dedrm" => Tag::Noise,
        _ if isbn || is_version(word) => Tag::Noise,
        _ => return None,
    })
}

fn is_version(word: &str) -> bool {
    word.strip_prefix('v')
        .and_then(|s| s.strip_suffix(".0"))
        .is_some_and(|n| n.parse::<u32>().is_ok())
}

/// What is known so far while reading a name.
#[derive(Default)]
struct Reading {
    release: Release,
    years: Vec<(usize, u16)>,
    /// Where the last number was. Years before it are the series's.
    unit_at: Option<usize>,
}

impl Reading {
    fn add_year(&mut self, at: usize, numbers: &Numbers) {
        self.years.push((at, numbers.start as u16));
    }

    fn slot(&mut self, unit: Unit) -> &mut Option<Numbers> {
        match unit {
            Unit::Volume => &mut self.release.volume,
            Unit::Chapter => &mut self.release.chapter,
            Unit::Issue => &mut self.release.issue,
        }
    }

    fn add_unit(&mut self, unit: Unit, numbers: Numbers, at: usize) {
        // `v2016` is how some libraries write the year a series began.
        if unit == Unit::Volume && is_year(&numbers) {
            return self.add_year(at, &numbers);
        }
        match self.slot(unit) {
            slot @ None => *slot = Some(numbers),
            // `v01 v02` is a run too.
            Some(so_far) if numbers.start == so_far.end + 1.0 => so_far.end = numbers.end,
            Some(_) => return,
        }
        self.unit_at = Some(at);
    }

    fn add_tag(&mut self, tag: Tag) {
        let release = &mut self.release;
        match tag {
            Tag::Format(format) => release.formats.push(format),
            Tag::Language(code) => release.languages.push(code),
            Tag::Hint(hint) => {
                release.hints.insert(hint);
            }
            Tag::Collection(kind) | Tag::Bundle(kind) => {
                release.bundle |= matches!(tag, Tag::Bundle(_));
                release.collection = Some(kind);
            }
            Tag::Pixels(height) => release.pixels = Some(height),
            Tag::Noise | Tag::Edition => {}
        }
    }

    /// Read what follows a title. `None` when it holds words that nothing explains, so the
    /// title goes on.
    fn outside(&mut self, tokens: &[Token]) -> Option<()> {
        // Once a number is certain, the words after it are a subtitle.
        let mut certain = false;
        // The number of a volume or collection can follow without zeros: `Omnibus 1`.
        let mut number_next = false;
        let mut i = 0;
        while let Some(token) = tokens.get(i) {
            let field = numbered(tokens, i);
            if let Some((Some(unit), numbers, taken)) = field {
                // The number before a marked one belongs to the title: `No. 6 v01`.
                if self.release.bare.is_some() && !certain {
                    return None;
                }
                let late_volume = unit == Unit::Volume
                    && self.release.has_number()
                    && self.release.volume.is_none();
                if !late_volume {
                    self.add_unit(unit, numbers, token.at);
                }
                (certain, number_next) = (true, true);
                i += taken;
            } else if let Some((None, numbers, taken)) = field {
                let padded = numbers.digits > 1 && token.text.starts_with('0');
                let expected = number_next && token.gap != Gap::Dash;
                if is_year(&numbers) {
                    self.add_year(token.at, &numbers);
                } else if self.release.bare.is_none()
                    && (padded || expected || (!certain && token.gap != Gap::Hyphen))
                {
                    self.release.bare = Some(numbers);
                    self.unit_at = Some(token.at);
                    certain |= padded || taken == 3;
                } else if !certain {
                    return None;
                }
                number_next = false;
                i += taken;
            } else if certain
                && i + 1 == tokens.len()
                && let Some(code) = language(&token.text)
            {
                self.add_tag(Tag::Language(code));
                i += 1;
            } else if let Some((tag, taken)) = tag(tokens, i) {
                self.add_tag(tag);
                if matches!(tag, Tag::Collection(_) | Tag::Bundle(_)) {
                    (certain, number_next) = (true, true);
                }
                i += taken;
            } else {
                // The last words of `EPUB-GROUP` name who made the release.
                let made_by = i > 0 && tokens[i..].iter().all(|token| token.gap == Gap::Hyphen);
                if !certain && !made_by {
                    return None;
                }
                number_next = false;
                i += 1;
            }
        }
        Some(())
    }

    fn group(&mut self, group: &Group, collected: bool) {
        let numbered = self.release.has_number();
        for &field in &group.fields {
            match field {
                Field::Tag(tag) => self.add_tag(tag),
                Field::Year(at, year) => self.add_year(at, &year),
                Field::Number(at, unit, numbers) => {
                    self.release.grouped_numbers.push(numbers);
                    // An explicit serial number takes precedence unless the group
                    // describes what a collection holds. Keep the evidence either way.
                    if numbered && !(collected && numbers.is_run()) {
                        continue;
                    }
                    if let Some(unit) = unit {
                        *self.slot(unit) = None;
                        self.add_unit(unit, numbers, at);
                    } else if numbers.is_run() {
                        self.release.bare = Some(numbers);
                        self.unit_at = Some(at);
                    }
                }
                Field::Unknown => {}
            }
        }
    }

    fn finish(mut self, title: &[Token]) -> Release {
        let unit_at = self.unit_at.unwrap_or(0);
        let mut years = self.years.iter();
        self.release.series_year = years
            .clone()
            .find(|(at, _)| *at < unit_at)
            .map(|(_, year)| *year);
        self.release.release_year = years.find(|(at, _)| *at >= unit_at).map(|(_, year)| *year);
        self.release.title = title
            .iter()
            .map(|token| token.text.as_str())
            .collect::<Vec<_>>()
            .join(" ");
        self.release
    }
}

/// Classify a qualifier once. Title validation and unit selection consume the same fields.
#[derive(Clone, Copy)]
enum Field {
    Tag(Tag),
    Year(usize, Numbers),
    Number(usize, Option<Unit>, Numbers),
    Unknown,
}

struct Group {
    tokens: Vec<Token>,
    fields: Vec<Field>,
}

impl Group {
    fn single_word(&self) -> Option<&str> {
        match self.tokens.as_slice() {
            [word] => Some(&word.text),
            _ => None,
        }
    }

    fn parse(tokens: &[Token]) -> Self {
        // Short codes like "it" or "de" only name languages in a language-only group.
        let languages = tokens
            .iter()
            .all(|t| language(&t.text).is_some() || matches!(t.text.as_str(), "us" | "gb" | "br"));
        let mut fields = Vec::new();
        let mut i = 0;
        while let Some(t) = tokens.get(i) {
            if languages {
                if let Some(code) = language(&t.text) {
                    fields.push(Field::Tag(Tag::Language(code)));
                }
                i += 1;
            } else if let Some((unit, n, taken)) = numbered(tokens, i) {
                if unit.is_none() && is_year(&n) {
                    fields.push(Field::Year(t.at, n));
                    // An ISO date contains a month and day, not two more units.
                    if let [month, day, ..] = &tokens[i + taken..]
                        && month.gap == Gap::Hyphen
                        && day.gap == Gap::Hyphen
                        && matches!(month.text.parse::<u8>(), Ok(1..=12))
                        && matches!(day.text.parse::<u8>(), Ok(1..=31))
                    {
                        i += 2;
                    }
                } else {
                    fields.push(Field::Number(t.at, unit, n));
                }
                i += taken;
            } else if let Some((tag, taken)) = tag(tokens, i) {
                fields.push(Field::Tag(tag));
                i += taken;
            } else {
                fields.push(Field::Unknown);
                i += 1;
            }
        }
        Self {
            tokens: tokens.to_vec(),
            fields,
        }
    }

    /// A series name followed by one short position. Every name word must be
    /// unexplained by the tag and number grammar, so a run or bundle cannot hide here.
    fn is_series_position(&self) -> bool {
        let [words @ .., Field::Number(_, unit, n)] = self.fields.as_slice() else {
            return false;
        };
        if words.is_empty()
            || !words.iter().all(|f| matches!(f, Field::Unknown))
            || *unit == Some(Unit::Chapter)
            || n.digits > 3
            || n.is_run()
        {
            return false;
        }
        // A unit label by itself is not a series name. A single Number field
        // may also span more than one position, as in "2 of 3".
        let (name, position) = self.tokens.split_at(words.len());
        !name.iter().any(|t| {
            t.text == "part"
                || Unit::WORDS
                    .iter()
                    .any(|(word, _)| *word == t.text && word.len() > 1)
        }) && position.len() == marked_unit(position, 0).map_or(1, |(_, _, len)| len)
    }

    /// A bracket around only the ordinal can end a leading series label:
    /// "Series [2] - Title - Author". The title and author must still follow.
    fn prefix_end(&self, outside: &[Token]) -> Option<usize> {
        let [position] = self.tokens.as_slice() else {
            return None;
        };
        number(&position.text)?;
        let end = outside
            .iter()
            .position(|t| t.at == position.at + 1 && t.gap == Gap::Dash)?;
        if outside[..end].iter().any(|t| t.gap == Gap::Dash) {
            return None;
        }
        let mut prefix = outside[..end].to_vec();
        prefix.push(position.clone());
        Group::parse(&prefix).is_series_position().then_some(end)
    }
}

/// Embedded titles are not filenames. Only strip a complete, trailing
/// series position, using the same ordinal grammar as a release listing.
pub(crate) fn without_series_position(title: &str) -> Option<&str> {
    let (main, position) = title.trim_end().strip_suffix(')')?.split_once('(')?;
    if position.contains(['(', ')', '[', ']', '{', '}']) {
        return None;
    }
    Group::parse(&tokens(position))
        .is_series_position()
        .then_some(main.trim_end())
}

struct Name {
    outside: Vec<Token>,
    groups: Vec<Group>,
    /// From the end of the name, last first.
    extensions: Vec<FileFormat>,
}

fn split(name: &str, titles: &[String]) -> Name {
    let mut name = name.trim();
    // Some cross-posts append a bracketed hex identifier after the scene group.
    if let Some((scene, id)) = name
        .strip_suffix("]-xpost")
        .and_then(|s| s.rsplit_once(" ["))
        && (8..=16).contains(&id.len())
        && id.bytes().all(|b| b.is_ascii_hexdigit())
        && id.bytes().any(|b| b.is_ascii_digit())
        && scene
            .rsplit_once('-')
            .is_some_and(|(stem, _)| stem.contains('.'))
    {
        name = scene;
    }
    let listing = name;
    let mut extensions = Vec::new();
    while let Some((rest, extension)) = name.rsplit_once('.') {
        let extension = extension.to_ascii_lowercase();
        let format = FileFormat::from_extension(&extension);
        if matches!(extension.as_str(), "nzb" | "torrent") {
            name = rest;
            continue;
        }
        // Behind another extension only what can be nothing else counts: "The.Bat.epub".
        let Some(format) = format
            .filter(|_| extensions.is_empty() || matches!(&*extension, "exe" | "scr" | "epub"))
        else {
            break;
        };
        // Removing a transfer wrapper can expose the last word of a dotted title.
        if name != listing
            && FileFormat::container(&extension, true) != FileFormat::container(&extension, false)
        {
            let parts = tokens(name);
            if parts
                .last()
                .is_some_and(|last| title_word(&parts, last.at, 1, titles))
            {
                break;
            }
        }
        extensions.push(format);
        name = rest;
    }
    let mut parts = tokens(name);
    // Keep bracketed title words in order when reading the identity too.
    let mut at = 0;
    while at < parts.len() {
        let group = parts[at].group;
        let end = at + parts[at..].iter().take_while(|p| p.group == group).count();
        if group != 0
            && parts[at..end].iter().any(|p| {
                FileFormat::container(&p.text, true) != FileFormat::container(&p.text, false)
            })
            && in_title(&parts, at, end - at, titles)
        {
            for part in &mut parts[at..end] {
                part.group = 0;
            }
        }
        at = end;
    }
    let (outside, inside): (Vec<_>, Vec<_>) = parts.into_iter().partition(|token| token.group == 0);
    let groups = inside
        .chunk_by(|a, b| a.group == b.group)
        .map(Group::parse)
        .collect();
    Name {
        outside,
        groups,
        extensions,
    }
}

impl Name {
    /// In a versioned listing, a padded series position can separate the
    /// series from the title even when the second dash was omitted.
    fn series_starts(&self, first: usize, titles: &[String]) -> impl Iterator<Item = usize> {
        let tokens = &self.outside;
        let versioned = self
            .groups
            .iter()
            .any(|g| g.single_word().is_some_and(is_version));
        (first + 1..tokens.len()).filter(move |&at| {
            let prefix = &tokens[first..at];
            let position = &tokens[at - 1].text;
            let separated = tokens[at].gap == Gap::Dash;
            if !number(position).is_some_and(|n| n.digits <= 3) {
                return false;
            }
            if prefix.len() == 1 {
                return separated
                    || (prefix[0].gap == Gap::Dash
                        && position.starts_with('0')
                        && filed_title(&tokens[at..], titles));
            }
            (separated || (versioned && position.starts_with('0')))
                && prefix[0].gap == Gap::Dash
                && prefix[1..].iter().all(|t| t.gap != Gap::Dash)
                && Group::parse(prefix).is_series_position()
        })
    }

    /// Read the name with a title from `start` to `end`. `None` when what follows does not fit.
    fn read(&self, start: usize, end: usize, after: usize) -> Option<Release> {
        let mut reading = Reading::default();
        reading.release.formats.clone_from(&self.extensions);
        reading.outside(&self.outside[after..])?;
        // A binding can follow its contents, as in "v01 [v04-v06] (Omnibus)".
        let collected = reading.release.collection.is_some()
            || self
                .groups
                .iter()
                .flat_map(|g| &g.fields)
                .any(|f| matches!(f, Field::Tag(Tag::Collection(_) | Tag::Bundle(_))));
        for group in &self.groups {
            reading.group(group, collected);
        }
        // A concrete container takes priority over optional format tags. Keep explicit refusals.
        if self.extensions.first().is_some_and(|f| f.is_readable()) {
            reading.release.formats.retain(|f| !f.is_readable());
            reading.release.formats.insert(0, self.extensions[0]);
        }
        Some(reading.finish(&self.outside[start..end]))
    }
}

/// Read a name without knowing what it should be.
pub fn parse_release(name: &str) -> Release {
    let name = split(name, &[]);
    let words = name.outside.len();
    // The shortest title that leaves nothing unexplained. All of it always does.
    (words.min(1)..=words)
        .find_map(|end| name.read(0, end, end))
        .unwrap_or_default()
}

/// What a release has to be called.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Names {
    pub titles: Vec<String>,
    pub creators: Vec<String>,
    /// Only publishers or imprints credited by the catalogue for this work.
    pub publishers: Vec<String>,
    /// Books are also named by series and position: `Dune 02 - Dune Messiah`. And a book may be
    /// named without its subtitle, as long as its author is there.
    pub is_book: bool,
}

/// Skip creators at `at`, however many there are: `Terry Pratchett & Neil Gaiman`.
fn skip_creators(tokens: &[Token], mut at: usize, creators: &[Vec<String>]) -> usize {
    loop {
        let start = at
            + usize::from(
                tokens
                    .get(at)
                    .is_some_and(|token| matches!(token.text.as_str(), "and" | "by")),
            );
        let named = |len: usize| {
            let Some(found) = tokens.get(start..start + len) else {
                return false;
            };
            let found: Vec<String> = found.iter().map(|token| token.text.clone()).collect();
            creators.iter().any(|name| {
                same_person(&found, name) || (found.len() == 1 && name.last() == found.first())
            })
        };
        // The longest name first, so "Frank Herbert" is not read as "Herbert" alone.
        let Some(len) = (1..=6).rev().find(|len| named(*len)) else {
            return at;
        };
        at = start + len;
    }
}

/// Some subjects repeat the exact catalogue title and byline before the
/// filename. Only skip a complete credit followed by another credited name.
fn repeated_byline(tokens: &[Token], titles: &[String], creators: &[Vec<String>]) -> Option<usize> {
    let by = tokens.iter().position(|t| t.text == "by")?;
    let dash = (by + 2..tokens.len()).find(|&i| tokens[i].gap == Gap::Dash)?;
    if !titles.contains(&key_of(&tokens[..by]))
        || skip_creators(&tokens[..dash], by, creators) != dash
    {
        return None;
    }
    let first = skip_creators(tokens, dash, creators);
    (first > dash).then_some(first)
}

fn filed_title(tokens: &[Token], titles: &[String]) -> bool {
    let (last, rest) = tokens.split_last().expect("nonempty title");
    last.comma
        && is_article(&last.text)
        && titles.iter().any(|title| {
            words(title)
                .iter()
                .map(String::as_str)
                .eq(std::iter::once(last.as_ref()).chain(rest.iter().map(AsRef::as_ref)))
        })
}

/// In a scene filename the year and format tags delimit a trailing series
/// label. Leave the entire dated suffix for the ordinary format and year checks.
fn scene_series_end(tail: &[Token]) -> Option<usize> {
    let year = tail
        .iter()
        .position(|t| number(&t.text).is_some_and(|n| is_year(&n)))?;
    let [_, retail, format, ebook, group, ..] = &tail[year..] else {
        return None;
    };
    if !matches!(one_word_tag(&retail.text), Some(Tag::Hint(Hint::Digital)))
        || FileFormat::from_word(&format.text).is_none()
        || ebook.text != "ebook"
        || group.gap != Gap::Hyphen
    {
        return None;
    }
    let series = Group::parse(&tail[..year]);
    (series.tokens.len() >= 3
        && is_article(&series.tokens[0].text)
        && matches!(series.fields.last(), Some(Field::Number(_, None, _)))
        && series.tokens.iter().all(|t| t.gap == Gap::Space)
        && series.is_series_position())
    .then_some(year)
}

/// A catalogue may credit the original publisher but omit the local imprint.
/// Only the first tight dash can introduce a complete serial title. Require an
/// explicit unit, never a bare number or an arbitrary suffix of a franchise.
fn scene_title(tokens: &[Token], titles: &[String]) -> Option<usize> {
    let start = tokens.iter().position(|t| t.gap != Gap::Space)?;
    let prefix = &tokens[..start];
    if start == 0
        || tokens[start].gap != Gap::Hyphen
        || prefix.iter().enumerate().any(|(i, t)| {
            numbered(prefix, i).is_some()
                || FileFormat::from_word(&t.text).is_some()
                || titles.contains(&key_of(&prefix[..=i]))
        })
    {
        return None;
    }
    (start + 1..tokens.len()).rev().find_map(|end| {
        if !titles.contains(&key_of(&tokens[start..end])) {
            return None;
        }
        // Some listings repeat the name after a bracketed series year.
        let repeated = end + (end - start);
        if tokens[end].gap == Gap::Dash
            && tokens[end].at > tokens[end - 1].at + 1
            && tokens
                .get(end..repeated)
                .is_some_and(|next| key_of(next) == key_of(&tokens[start..end]))
            && marked_unit(tokens, repeated).is_some()
        {
            return Some(end);
        }
        let (_, _, taken) = marked_unit(tokens, end)?;
        // A plain shelf title such as "Other-Harbour v01" still needs a
        // credited publisher. A scene listing has a dotted unit (".Vol.01")
        // or supplies its own edition tags.
        if taken == 2 && tokens[end].dotted && tokens[end + 1].dotted {
            return Some(start);
        }
        let scene = tokens[end + taken..].iter().any(|t| {
            matches!(
                one_word_tag(&t.text),
                Some(
                    Tag::Edition
                        | Tag::Hint(Hint::Digital | Hint::ProseEdition | Hint::IllustratedEdition)
                )
            )
        });
        scene.then_some(start)
    })
}

/// Read a name as one of `names`. `None` when it is something else.
pub fn read_as(name: &str, names: &Names) -> Option<Release> {
    let mut name = split(name, &names.titles);
    let tokens = &name.outside;
    let creators: Vec<_> = names
        .creators
        .iter()
        .map(|creator| words(creator))
        .filter(|c| !c.is_empty())
        .collect();
    let named_in =
        |tokens: &[Token]| (0..tokens.len()).any(|at| skip_creators(tokens, at, &creators) > at);

    let key_list = |titles: &mut dyn Iterator<Item = &str>| {
        titles.map(key).filter(|key| !key.is_empty()).collect()
    };
    let titles: Vec<String> = key_list(&mut names.titles.iter().map(String::as_str));
    let without_subtitle: Vec<String> = key_list(
        &mut names
            .titles
            .iter()
            .filter_map(|title| Some(title.split_once(':')?.0))
            .filter(|_| names.is_book),
    );

    let mut first = skip_creators(tokens, 0, &creators);
    if names.is_book && first == 0 {
        first = repeated_byline(tokens, &titles, &creators).unwrap_or(0);
    }
    let mut starts = vec![first, 0];
    let mut series_group = None;
    let mut creator_group = false;
    let mut edition_code = false;
    if names.is_book {
        for (i, group) in name.groups.iter().enumerate() {
            if skip_creators(&group.tokens, 0, &creators) == group.tokens.len() {
                creator_group = true;
                continue;
            }
            if matches!(group.single_word(), Some("uk" | "r" | "arc")) {
                edition_code = true;
                continue;
            }
            if !group.fields.iter().any(|f| matches!(f, Field::Unknown))
                || names
                    .publishers
                    .iter()
                    .any(|publisher| group.tokens.iter().map(AsRef::as_ref).eq(words(publisher)))
            {
                continue;
            }
            if series_group.is_some() || !group.is_series_position() {
                return None;
            }
            series_group = Some(i);
        }
        if let Some(i) = series_group {
            // Neither creator evidence nor a unit of the requested book.
            name.groups.remove(i);
        } else if first > 0 {
            starts.splice(0..0, name.series_starts(first, &names.titles));
        } else if let Some((i, end)) = name
            .groups
            .iter()
            .enumerate()
            .find_map(|(i, g)| Some((i, g.prefix_end(tokens)?)))
        {
            name.groups.remove(i);
            series_group = Some(i);
            starts = vec![end];
        }
    } else {
        creator_group = name.groups.iter().any(|g| named_in(&g.tokens));
        for publisher in &names.publishers {
            let parts = words(publisher);
            let stem = super::discover::publisher_stem(&parts);
            for prefix in [parts.as_slice(), stem] {
                if tokens
                    .iter()
                    .take(prefix.len())
                    .map(AsRef::as_ref)
                    .eq(prefix.iter().map(String::as_str))
                {
                    starts.push(prefix.len());
                }
            }
        }
        starts.extend(scene_title(tokens, &titles));
        starts.dedup();
    }
    starts.into_iter().find_map(|start| {
        // The longest title first, so "Blade Runner 2049" is not read as number 2049.
        (start..tokens.len()).rev().find_map(|last| {
            let end = last + 1;
            let mut after = skip_creators(tokens, end, &creators);
            let names_creator = creator_group
                || after > end
                || if names.is_book {
                    first > 0 && start >= first
                } else {
                    named_in(&tokens[..start])
                };
            let key = key_of(&tokens[start..end]);
            let credited = names.is_book && names_creator;
            // A catalogue article may be filed last, after a comma.
            let exact = titles.contains(&key)
                || (credited && filed_title(&tokens[start..end], &names.titles));
            if edition_code || series_group.is_some() || (names.is_book && start > first) {
                // Only an independently credited, full title can explain a series position.
                if !credited || !exact {
                    return None;
                }
            } else if !exact && !(names_creator && without_subtitle.contains(&key)) {
                return None;
            }
            if credited && exact && matches!(&tokens[after..], [t] if t.text == "repost") {
                after += 1;
            }
            if credited
                && exact
                && start == first
                && first > 0
                && series_group.is_none()
                && let Some(len) = scene_series_end(&tokens[after..])
            {
                after += len;
            }
            Some(Release {
                names_creator,
                ..name.read(start, end, after)?
            })
        })
    })
}

fn title_windows<'a>(
    parts: &'a [Token],
    titles: &'a [String],
) -> impl Iterator<Item = (usize, &'a [Token])> {
    titles
        .iter()
        .map(|t| words(t))
        .filter(|w| !w.is_empty())
        .flat_map(|words| {
            parts
                .windows(words.len())
                .enumerate()
                .filter(move |(_, window)| window.iter().map(AsRef::as_ref).eq(&words))
        })
}

fn in_title(parts: &[Token], at: usize, count: usize, titles: &[String]) -> bool {
    title_windows(parts, titles)
        .any(|(start, window)| start <= at && at + count <= start + window.len())
}

// A title with prose can recur in a series or credit. A suffix made entirely
// of container words can only be explained by the first title occurrence.
fn title_word(parts: &[Token], at: usize, count: usize, titles: &[String]) -> bool {
    title_windows(parts, titles).any(|(start, window)| {
        start <= at
            && at + count <= start + window.len()
            && ((window.iter().all(|t| t.group == parts[at].group)
                && window
                    .iter()
                    .any(|t| FileFormat::container(&t.text, true).is_none()))
                || !title_windows(parts, titles).any(|(previous, _)| previous < start))
    })
}

// Bracketed qualifiers can interrupt either side of a scene credit. Keep the
// original token positions so the credit itself never becomes a format tag.
fn media_tags(parts: &[Token], titles: &[String]) -> Vec<bool> {
    let mut outside: Vec<_> = parts.iter().filter(|p| p.group == 0).collect();
    let mut tagged = vec![false; parts.len()];
    while let Some(&part) = outside.last() {
        let word = part.text.as_str();
        if part.dotted
            && (matches!(word, "nzb" | "torrent") || FileFormat::from_extension(word).is_some())
        {
            tagged[part.at] = true;
        } else if (part.gap != Gap::Hyphen && !part.attached_to_group)
            || outside.len() == 1
            || title_word(parts, part.at, 1, titles)
        {
            break;
        }
        outside.pop();
    }
    let prefix: Vec<_> = outside.into_iter().cloned().collect();
    if let Some(start) = post_unit_tags(&prefix) {
        for part in &prefix[start..] {
            tagged[part.at] = true;
        }
    }
    tagged
}

// A unit introduces format tags only if the rest is entirely qualifiers.
fn post_unit_tags(parts: &[Token]) -> Option<usize> {
    let mut start = None;
    let mut number_next = false;
    let mut remaining = parts;
    while let Some((part, rest)) = remaining.split_first() {
        if part.gap == Gap::Dash {
            start = None;
            number_next = false;
        }
        if let Some((unit, n, taken)) = numbered(remaining, 0) {
            remaining = &remaining[taken..];
            if unit.is_some()
                || number_next
                || n.is_run()
                || (n.digits > 1 && part.text.starts_with('0'))
            {
                start.get_or_insert(parts.len() - remaining.len());
            } else if !is_year(&n) {
                start = None;
            }
            number_next = unit.is_some();
        } else if let Some((tag, taken)) = tag(remaining, 0) {
            number_next = matches!(tag, Tag::Collection(_) | Tag::Bundle(_));
            remaining = &remaining[taken..];
        } else {
            number_next = false;
            if language(&part.text).is_none() && FileFormat::container(&part.text, true).is_none() {
                start = None;
            }
            remaining = rest;
        }
    }
    start
}

/// Inspect the entire transport name, including tags that an identity parse
/// could otherwise consume as part of the title or discard as a release group.
pub(super) fn media(name: &str, titles: &[String]) -> Option<FileFormat> {
    let lower = name.trim().to_ascii_lowercase();
    let parts = tokens(&lower);
    let tagged = std::cell::LazyCell::new(|| media_tags(&parts, titles));
    let mut other = None;
    for group in parts.chunk_by(|a, b| a.group == b.group) {
        for part in group {
            let Some(format) = FileFormat::container(&part.text, true) else {
                continue;
            };
            if FileFormat::container(&part.text, false).is_none() {
                let is_word = if part.group != 0 {
                    title_word(&parts, group[0].at, group.len(), titles)
                } else {
                    !tagged[part.at] || title_word(&parts, part.at, 1, titles)
                };
                if is_word {
                    continue;
                }
            }
            if format == FileFormat::Executable {
                return Some(format);
            }
            other = Some(format);
        }
    }
    let fields: Vec<&str> = parts.iter().map(AsRef::as_ref).collect();
    if fields.iter().any(|s| {
        matches!(
            *s,
            "brrip" | "webdl" | "webrip" | "dvdrip" | "h264" | "h265" | "hevc2" | "av1"
        ) || video_tag(s)
    }) || fields.windows(2).any(|w| {
        matches!(
            w,
            ["web", "dl" | "rip"]
                | ["blu", "ray"]
                | ["h", "264" | "265"]
                | ["ac", "3"]
                | ["dual", "audio"]
        )
    }) {
        return Some(FileFormat::Other);
    }
    other
}

/// Check safety tags across the whole listing. Only an exact catalogue
/// title can account for a tag used as a word in that title.
pub(super) fn unsafe_hint(raw: &str, titles: &[String]) -> Option<Hint> {
    let fields = tokens(raw);
    let mut at = 0;
    while at < fields.len() {
        let Some((tag, count)) = tag(&fields, at) else {
            at += 1;
            continue;
        };
        if let Tag::Hint(hint @ (Hint::Protected | Hint::Sample)) = tag
            && !in_title(&fields, at, count, titles)
        {
            return Some(hint);
        }
        at += count;
    }
    None
}

/// Require a whole, attested title. An unresolved serial must still have
/// its own marked unit immediately after it. Never borrow a prefix number.
pub(super) fn unresolved_title(raw: &str, titles: &[String], book: bool) -> Option<Release> {
    let name = split(raw, titles);
    let t = &name.outside;
    for title in titles {
        let parts = words(title);
        if parts.is_empty() {
            continue;
        }
        for (start, window) in t.windows(parts.len()).enumerate() {
            if !window.iter().map(AsRef::as_ref).eq(&parts) {
                continue;
            }
            let end = start + parts.len();
            let prefix = Group::parse(&t[..start]);
            let series = book && t[start].gap == Gap::Dash && prefix.is_series_position();
            if !series
                && prefix.fields.iter().any(|f| match f {
                    Field::Unknown => false,
                    Field::Tag(Tag::Hint(Hint::IllustratedEdition)) => book,
                    _ => true,
                })
            {
                continue;
            }
            if !book {
                if start == 0 || t[start].gap == Gap::Space || marked_unit(t, end).is_none() {
                    continue;
                }
                return name.read(start, end, end);
            }
            // A contiguous extra word changes the title. A delimited
            // subtitle or series field is evidence for the selector.
            if let Some(next) = t.get(end)
                && !next.comma
                && !next.dotted
                && next.gap == Gap::Space
                && tag(t, end).is_none()
                && !raw.contains(": ")
            {
                continue;
            }
            // Preserve tags even when a subtitle or attribution contains
            // unknown words. Only a separated series position may be dropped.
            let mut reading = Reading::default();
            reading.release.formats.clone_from(&name.extensions);
            reading.group(&Group::parse(&t[end..]), false);
            for g in &name.groups {
                if !(g.is_series_position() && g.tokens.last()?.at < t[start].at) {
                    reading.group(g, false);
                }
            }
            let r = reading.finish(window);
            if r.specifies_units() {
                continue;
            }
            return Some(r);
        }
    }
    None
}

pub(super) fn unit_only(stem: &str) -> bool {
    let t = tokens(stem);
    marked_unit(&t, 0).is_some_and(|(_, _, n)| n == t.len())
}
#[cfg(test)]
mod tests {
    use super::*;

    fn run(start: f64, end: f64) -> Option<(f64, f64)> {
        Some((start, end))
    }

    fn one(number: f64) -> Option<(f64, f64)> {
        run(number, number)
    }

    fn range(numbers: Option<Numbers>) -> Option<(f64, f64)> {
        numbers.map(|n| (n.start, n.end))
    }

    /// Title, volume, chapter, issue, bare number.
    type Read<'a> = (
        &'a str,
        Option<(f64, f64)>,
        Option<(f64, f64)>,
        Option<(f64, f64)>,
        Option<(f64, f64)>,
    );

    #[track_caller]
    fn reads(name: &str, expected: Read) -> Release {
        let release = parse_release(name);
        let (title, volume, chapter, issue, bare) = expected;
        assert_eq!(release.title, title, "title of {name}");
        assert_eq!(range(release.volume), volume, "volume of {name}");
        assert_eq!(range(release.chapter), chapter, "chapter of {name}");
        assert_eq!(range(release.issue), issue, "issue of {name}");
        assert_eq!(range(release.bare), bare, "bare number of {name}");
        release
    }

    fn years(release: &Release) -> (Option<u16>, Option<u16>) {
        (release.series_year, release.release_year)
    }

    #[test]
    fn numbers_are_found_however_they_are_written() {
        reads("Berserk v01-01", ("berserk", one(1.0), None, None, None));
        reads("Batman 5-5", ("batman 5 5", None, None, None, None));
        reads(
            "Berserk v01-v03 (Digital)",
            ("berserk", run(1.0, 3.0), None, None, None),
        );
        reads(
            "Berserk v01-03",
            ("berserk", run(1.0, 3.0), None, None, None),
        );
        reads(
            "Berserk Vol. 1-3",
            ("berserk", run(1.0, 3.0), None, None, None),
        );
        reads(
            "Berserk Vol. 1 - 3",
            ("berserk", run(1.0, 3.0), None, None, None),
        );
        reads(
            "Berserk Vol. 1 - 3 EPUB",
            ("berserk", run(1.0, 3.0), None, None, None),
        );
        reads(
            "Berserk Vol. 1 - Vol. 3",
            ("berserk", run(1.0, 3.0), None, None, None),
        );
        reads(
            "Berserk Volumes 1\u{2013}3",
            ("berserk", run(1.0, 3.0), None, None, None),
        );
        reads(
            "Berserk v01 v02 v03",
            ("berserk", run(1.0, 3.0), None, None, None),
        );
        reads("Berserk v01 v05", ("berserk", one(1.0), None, None, None));
        reads(
            "Berserk Vol. 1 - 100 Days",
            ("berserk", one(1.0), None, None, None),
        );
        reads(
            "Berserk Vol. 1 - 2016",
            ("berserk", one(1.0), None, None, None),
        );
        reads(
            "Berserk v03-01",
            ("berserk", one(3.0), None, None, one(1.0)),
        );
        reads(
            "Berserk v01 - Ch. 2",
            ("berserk", one(1.0), one(2.0), None, None),
        );
        reads(
            "One Piece Ch. 42",
            ("one piece", None, one(42.0), None, None),
        );
        reads(
            "One Piece - Chapter 10.5",
            ("one piece", None, one(10.5), None, None),
        );
        reads(
            "One Piece c001-008",
            ("one piece", None, run(1.0, 8.0), None, None),
        );
        reads(
            "One.Piece.v01c001-008.cbz",
            ("one piece", one(1.0), run(1.0, 8.0), None, None),
        );
        reads(
            "One Piece c1044v2",
            ("one piece", None, one(1044.0), None, None),
        );
        reads(
            "One Piece c1044 v2",
            ("one piece", None, one(1044.0), None, None),
        );
        reads(
            "Tower of God Ep. 12",
            ("tower of god", None, one(12.0), None, None),
        );
        reads("Saga #015 (2013)", ("saga", None, None, one(15.0), None));
        reads("Saga # 15", ("saga", None, None, one(15.0), None));
        reads("Saga Issues 1-6", ("saga", None, None, run(1.0, 6.0), None));
        reads("Saga #1-6 TPB", ("saga", None, None, run(1.0, 6.0), None));
        reads("Saga #1-#6", ("saga", None, None, run(1.0, 6.0), None));
        reads("Batman 001 (2016)", ("batman", None, None, None, one(1.0)));
        reads(
            "Batman 001-006 (2016)",
            ("batman", None, None, None, run(1.0, 6.0)),
        );
        reads("Batman 5-3", ("batman 5 3", None, None, None, None));
        reads(
            "Batman - 001 - The Court of Owls",
            ("batman", None, None, None, one(1.0)),
        );
        reads("Batman 1 of 6", ("batman", None, None, None, one(1.0)));
        reads(
            "Batman 1 of 6 The End",
            ("batman", None, None, None, one(1.0)),
        );
        reads(
            "Batman 1 of Six",
            ("batman 1 of six", None, None, None, None),
        );
        reads("Batman-001", ("batman", None, None, None, one(1.0)));
    }

    #[test]
    fn numbers_in_titles_stay_there() {
        reads("Plan C 05", ("plan c", None, None, None, one(5.0)));
        reads("Main St", ("main st", None, None, None, None));
        reads("Catch-22", ("catch 22", None, None, None, None));
        reads("1984 (1949).epub", ("1984", None, None, None, None));
        reads(
            "100 Bullets 005 (1999)",
            ("100 bullets", None, None, None, one(5.0)),
        );
        reads("Area 51 003", ("area 51", None, None, None, one(3.0)));
        reads(
            "Blade Runner 2049 001 (2020)",
            ("blade runner 2049", None, None, None, one(1.0)),
        );
        reads("No. 6 v01", ("no 6", one(1.0), None, None, None));
        reads(
            "V for Vendetta (1988)",
            ("v for vendetta", None, None, None, None),
        );
        reads(
            "20th Century Boys v01",
            ("20th century boys", one(1.0), None, None, None),
        );
        reads(
            "Digital Fortress (1998).epub",
            ("digital fortress", None, None, None, None),
        );
        reads(
            "The French Dispatch",
            ("the french dispatch", None, None, None, None),
        );
        reads("The Bat.epub", ("the bat", None, None, None, None));
        reads(
            "Fahrenheit 451 7th Printing",
            ("fahrenheit 451 7th printing", None, None, None, None),
        );
        reads("Volume (2010)", ("volume", None, None, None, None));
        reads("The Volume (3)", ("the volume", None, None, None, None));
        reads("Batman 0 Hour", ("batman 0 hour", None, None, None, None));
        reads("Batman 0", ("batman", None, None, None, one(0.0)));
        reads(
            "Heart of Darkness 10000",
            ("heart of darkness 10000", None, None, None, None),
        );
    }

    #[test]
    fn dots_part_words_or_mark_decimals() {
        reads(
            "Batman.001.2016.Digital.cbz",
            ("batman", None, None, None, one(1.0)),
        );
        reads(
            "One.Piece.Ch.10.5.cbz",
            ("one piece", None, one(10.5), None, None),
        );
        reads(
            "One.Piece.Ch.1044.5.cbz",
            ("one piece", None, one(1044.5), None, None),
        );
        reads(
            "One.Piece.Ch.10.25.cbz",
            ("one piece", None, one(10.25), None, None),
        );
        reads("Batman.2016.01.cbz", ("batman", None, None, None, one(1.0)));
        reads("Batman.1940.01.cbz", ("batman", None, None, None, one(1.0)));
        reads(
            "Batman.v2.5th.Printing",
            ("batman", one(2.0), None, None, None),
        );
        reads("Dune.v5.0.epub", ("dune", None, None, None, None));
        reads("Dune (v5.0) (epub)", ("dune", None, None, None, None));
    }

    #[test]
    fn a_year_before_the_number_is_the_series_and_after_it_the_issue() {
        assert_eq!(
            years(&parse_release("(1965) Dune.epub")),
            (None, Some(1965))
        );
        assert_eq!(
            years(&parse_release("Batman (2016) 050 (2018)")),
            (Some(2016), Some(2018))
        );
        assert_eq!(
            years(&parse_release("Batman (2016) #50")),
            (Some(2016), None)
        );
        assert_eq!(
            years(&parse_release("Batman 050 (2018)")),
            (None, Some(2018))
        );
        assert_eq!(years(&parse_release("Batman 2016 050")), (Some(2016), None));
        assert_eq!(
            years(&parse_release("Batman v2016 #50")),
            (Some(2016), None)
        );
        assert_eq!(
            years(&parse_release("Batman (1940-2011) 700")),
            (Some(1940), None)
        );
        assert_eq!(
            years(&parse_release("Batman 700 (2010-08-01)")),
            (None, Some(2010))
        );
        assert_eq!(
            years(&parse_release("Batman 700 (2010 2011)")),
            (None, Some(2010))
        );
        assert_eq!(
            years(&parse_release("Dune (1965).epub")),
            (None, Some(1965))
        );
        assert_eq!(
            years(&parse_release("Dune.1965.RETAIL.EPUB-GROUP")),
            (None, Some(1965))
        );
        assert_eq!(years(&parse_release("Dune 1899")), (None, None));
        assert_eq!(years(&parse_release("Dune (2040)")), (None, None));
        assert_eq!(
            years(&parse_release("Batman (2016) TPB (#1-6) (2017)")),
            (Some(2016), Some(2017))
        );
    }

    #[test]
    fn collections_say_what_they_are_and_hold() {
        let kind = |name: &str| parse_release(name).collection;
        assert_eq!(kind("Batman v01 (2017) (TPB)"), Some(EditionKind::Tpb));
        assert_eq!(kind("Batman v01 Trade Paperback"), Some(EditionKind::Tpb));
        assert_eq!(kind("Batman v01 HC"), Some(EditionKind::Hardcover));
        assert_eq!(kind("Berserk Tankobon v01"), Some(EditionKind::Tankobon));
        assert_eq!(kind("Berserk v01"), None);
        let deluxe = reads(
            "Berserk Deluxe Edition 1 (Vol. 1-3)",
            ("berserk", run(1.0, 3.0), None, None, one(1.0)),
        );
        assert_eq!(deluxe.collection, Some(EditionKind::Omnibus));
        reads(
            "Berserk Omnibus v01 (v01-v03)",
            ("berserk", run(1.0, 3.0), None, None, None),
        );
        reads(
            "Berserk Omnibus (1-3)",
            ("berserk", None, None, None, run(1.0, 3.0)),
        );
        reads(
            "Berserk Omnibus (2016-2018)",
            ("berserk", None, None, None, None),
        );
        reads(
            "Berserk Omnibus The Story So Far 3",
            ("berserk", None, None, None, None),
        );
        reads(
            "Berserk Compendium v01 (v02)",
            ("berserk", one(1.0), None, None, None),
        );
        // Without a collection, a second number in brackets says nothing.
        reads(
            "Berserk v01 (v02-v03) (4-5)",
            ("berserk", one(1.0), None, None, None),
        );
        reads(
            "Berserk (v02) (Digital)",
            ("berserk", one(2.0), None, None, None),
        );
        reads("Batman v3 #001", ("batman", one(3.0), None, one(1.0), None));
        reads("Batman v3 001", ("batman", one(3.0), None, None, one(1.0)));
        reads("Batman v3 1", ("batman", one(3.0), None, None, one(1.0)));
        reads(
            "Batman v01 The 3 Jokers",
            ("batman", one(1.0), None, None, None),
        );
    }

    #[test]
    fn formats_come_from_the_extension_and_the_tags() {
        use FileFormat::*;
        let formats = |name: &str| parse_release(name).formats;
        assert_eq!(formats("Dune.epub"), [Epub]);
        assert_eq!(formats("Dune.EPUB3"), [Epub]);
        assert_eq!(formats("Dune (EPUB) (MOBI)"), [Epub, Mobi]);
        assert_eq!(formats("Dune PDF AZW3 KFX"), [Pdf, Azw3, Azw3]);
        assert_eq!(formats("Batman 001.cbz.nzb"), [Cbz]);
        assert_eq!(formats("Batman 001.cbr.torrent"), [Cbr]);
        assert_eq!(formats("Dune.epub.zip"), [Archive, Epub]);
        assert_eq!(formats("Dune.epub.exe"), [Executable, Epub]);
        assert_eq!(formats("Dune.exe.epub"), [Epub, Executable]);
        assert_eq!(formats("Dune.scr.epub"), [Epub, Executable]);
        assert_eq!(formats("Dune Audiobook M4B"), [Other, Other]);
        assert_eq!(formats("Dune.txt"), [Other]);
        assert_eq!(formats("Batman 001.acbf"), [Other]);
        assert_eq!(formats("Batman.001.ACBF.cbz"), [Cbz]);
        assert_eq!(formats("The.Bat.epub"), [Epub]);
        assert_eq!(formats("Dune (1965)"), []);
        for program in [
            "exe", "scr", "bat", "cmd", "com", "msi", "vbs", "js", "jar", "ps1", "lnk", "iso",
            "img",
        ] {
            assert_eq!(
                formats(&format!("Dune.{program}")),
                [Executable],
                "{program}"
            );
        }
        for archive in ["zip", "rar", "7z", "tar", "gz"] {
            assert_eq!(formats(&format!("Dune.{archive}")), [Archive], "{archive}");
        }
        assert!(
            [Epub, Pdf, Cbz, Cbr]
                .iter()
                .all(|format| format.is_readable())
        );
        assert!(
            ![Mobi, Azw3, Archive, Other, Executable]
                .iter()
                .any(|format| format.is_readable())
        );
    }

    #[test]
    fn executable_evidence_wins_across_tags_and_nested_extensions() {
        use FileFormat::*;
        assert_eq!(FileFormat::from_word("wav"), Some(Other));
        assert_eq!(FileFormat::from_word("wave"), None);
        for name in [
            "Work [Jar WAV].epub",
            "Work [WAV Jar].epub",
            "Work (WAV) [Jar].epub",
            "Work.wav.jar.epub",
            "Work.jar.wav.epub",
            "Work.jar.vol0+1.par2",
            "Work.bat.vol10+05.par2.nzb",
            "Work.bat.pdf.zip.torrent",
            "Work.jar.cbr.7z.nzb",
            "Work 01-03 EN High Quality BAT 2020.cbz",
            "Work 1-3 JAR Digital.cbz",
            "Work Vol. 1 (2020) Digital JAR.cbz",
            "Work #1 (Digital) 2020 JAR.cbz",
        ] {
            assert_eq!(media(name, &[]), Some(Executable), "{name}");
        }
        for name in [
            "Work.wave.par2",
            "Work.vol0+1.par2",
            "Work WAV edition",
            "Work 1080p",
            "Work Dual Audio",
        ] {
            assert_eq!(media(name, &[]), Some(Other), "{name}");
        }
    }

    #[test]
    fn format_boundaries_stop_at_prose_and_unpadded_numbers() {
        use FileFormat::Executable;
        for name in [
            "Work 01 BAT",
            "Work 001 BAT",
            "Work 01 (2020) BAT",
            "Work v01 JAR WAV",
        ] {
            assert_eq!(media(name, &[]), Some(Executable), "{name}");
        }
        for name in [
            "Work 0 BAT",
            "Work 10 BAT",
            "Work 2020 BAT",
            "Work.Jar.Of.Light.epub",
        ] {
            assert_eq!(media(name, &[]), None, "{name}");
        }
        let release = parse_release("Work Vol1+Digital.cbz");
        assert_eq!(range(release.volume), one(1.0));
        assert!(release.hints.contains(&Hint::Digital));
    }

    #[test]
    fn transfer_wrappers_preserve_dotted_title_words_during_identity_parsing() {
        let names = book(&["Glass Jar", ""], &[]);
        for name in ["Glass.Jar.nzb", "Glass.Jar.torrent", "Glass.[Jar].epub"] {
            assert_eq!(media(name, &names.titles), None, "{name}");
            assert_eq!(read_as(name, &names).expect(name).title, "glass jar");
        }
        assert!(read_as("Glass.Jar", &names).is_none());
        assert_eq!(
            split("Glass.Jar.jar.nzb", &names.titles).extensions,
            [FileFormat::Executable]
        );
        assert_eq!(
            media("Glass.Jar.jar.nzb", &names.titles),
            Some(FileFormat::Executable)
        );
    }

    #[test]
    fn only_the_title_occurrence_can_explain_a_format_word() {
        let titles = ["Jar".into()];
        for name in [
            "Jar.epub",
            "Jar.zip",
            "Sylvia.Plath.Jar.epub",
            "Jar v01.cbz",
        ] {
            assert_eq!(media(name, &titles), None, "{name}");
        }
        for name in [
            "Jar.jar.epub",
            "Jar.jar",
            "Jar v01 JAR.cbz",
            "Jar [Jar].epub",
        ] {
            assert_eq!(media(name, &titles), Some(FileFormat::Executable), "{name}");
        }
        assert_eq!(media("Work v01 - The Last Run.cbz", &[]), None);
        assert_eq!(media("Work v01 Run Away.cbz", &[]), None);
    }

    #[test]
    fn scene_groups_leave_inner_suffixes_and_unit_tags_visible() {
        use FileFormat::{Executable, Other};
        for name in [
            ".jar.epub",
            "Work.jar (2020)-GROUP.epub",
            "Work.jar-GROUP (2020).epub",
            "Work.jar-Team-xpost.epub.nzb",
            "Work v01 Digital JAR-PAR.cbz",
            "Work v01 (Digital) BAT-Team-xpost.cbz",
            "Work TPB 1 BAT.cbz",
            "Work Omnibus 1 JAR.cbz",
            "Work Box Set 1 JAR.cbz",
            "Work v01 2 JAR.cbz",
            "Work-EXE.epub",
        ] {
            assert_eq!(media(name, &[]), Some(Executable), "{name}");
        }
        assert_eq!(media("Work-MP3.epub", &[]), Some(Other));
        for name in [
            "Work v01-PAR.cbz",
            "Work v01-RA-Team.cbz",
            "Work v01 (Digital) - Run.cbz",
            "Work v01 (Digital)- Run.cbz",
            "-Jar.epub",
            "Work TPB - 1 Run.cbz",
            "Work TPB Digital 1 Run.cbz",
            "Work TPB Notes 1 Run.cbz",
        ] {
            assert_eq!(media(name, &[]), None, "{name}");
        }
        assert_eq!(media("Work-Run.epub", &["Work-Run".into()]), None);
        assert_eq!(
            media("Glass.Jar-River-Bank.epub", &["River Bank".into()]),
            None
        );
        assert_eq!(media("Glass.Jar-Team.epub", &["Glass Jar".into()]), None);
    }

    #[test]
    fn only_a_full_title_can_repeat_across_a_format_boundary() {
        use FileFormat::Executable;
        let titles = ["Wave".into(), "Wave Run".into()];
        assert_eq!(media("Wave.Run.zip", &titles), None);
        assert_eq!(media("Wave.Run.wave.run.epub", &titles), Some(Executable));
        let titles = ["Glass".into(), "Glass Jar".into()];
        assert_eq!(media("Glass.[Jar].epub", &titles), None);
        assert_eq!(media("Glass.Jar (1963).epub", &titles), None);
        assert_eq!(media("Glass.Jar.01.Glass.Jar.epub", &titles), None);
        assert_eq!(
            media("Glass.Jar.01.Glass.[Jar].epub", &titles),
            Some(Executable)
        );
        assert_eq!(media("Glass Jar [JAR].epub", &titles), Some(Executable));
        for listing in ["Glass Jar [JAR].epub", "[JAR] Glass Jar.epub"] {
            let name = split(listing, &titles);
            assert_eq!(name.groups.len(), 1);
            assert_eq!(name.groups[0].single_word(), Some("jar"));
        }
    }

    #[test]
    fn languages_are_recognised_where_they_are_meant() {
        let languages = |name: &str| parse_release(name).languages;
        assert_eq!(languages("Dune (en)"), ["en"]);
        assert_eq!(languages("Dune (en-US)"), ["en"]);
        assert_eq!(languages("Dune [EN+FR]"), ["en", "fr"]);
        assert_eq!(languages("Dune (German) epub"), ["de"]);
        assert_eq!(languages("Dune German EPUB"), ["de"]);
        assert_eq!(languages("Dune (it group)"), [""; 0]);
        assert_eq!(languages("Dune it"), [""; 0]);
        for (words, code) in [
            (["eng", "english"], "en"),
            (["jpn", "japanese"], "ja"),
            (["kor", "korean"], "ko"),
            (["chi", "chinese"], "zh"),
            (["fre", "french"], "fr"),
            (["ger", "german"], "de"),
            (["spa", "spanish"], "es"),
            (["ita", "italian"], "it"),
            (["por", "portuguese"], "pt"),
            (["dut", "dutch"], "nl"),
            (["pol", "polish"], "pl"),
            (["rus", "russian"], "ru"),
            (["swe", "swedish"], "sv"),
            (["tur", "turkish"], "tr"),
            (["vie", "vietnamese"], "vi"),
            (["ind", "indonesian"], "id"),
        ] {
            assert_eq!(words.map(language), [Some(code); 2]);
            assert_eq!(language(code), Some(code));
        }
        assert_eq!(language("klingon"), None);
    }

    #[test]
    fn tags_become_hints() {
        use Hint::*;
        let hints = |name: &str| parse_release(name).hints.into_iter().collect::<Vec<_>>();
        assert_eq!(hints("Dune (Retail) (HQ)"), [Digital, HighQuality]);
        assert_eq!(hints("Dune Official"), [Digital]);
        assert_eq!(hints("Dune (web-dl)"), [Digital]);
        assert_eq!(hints("Dune (High Quality)"), [HighQuality]);
        assert_eq!(hints("Dune (Low Res)"), [LowQuality]);
        assert_eq!(hints("Dune (compressed)"), [LowQuality]);
        assert_eq!(hints("Dune (Web-Rip)"), [WebRip]);
        assert_eq!(hints("Dune (Webrip)"), [WebRip]);
        assert_eq!(hints("Dune (Scan) (OCR)"), [Scan, Ocr]);
        assert_eq!(hints("Dune (c2c)"), [Scan]);
        assert_eq!(hints("Dune (Webtoon)"), [Strip]);
        assert_eq!(hints("Dune (Long Strip)"), [Strip]);
        assert_eq!(hints("Dune [Raw]"), [Raw]);
        assert_eq!(hints("Dune (DRM)"), [Protected]);
        assert_eq!(hints("Dune EPUB password protected"), [Protected]);
        assert_eq!(hints("Dune encrypted"), [Protected]);
        assert_eq!(hints("Dune.Sample.epub"), [Sample]);
        assert_eq!(hints("Dune: A Novel"), [ProseEdition]);
        for free in [
            "Dune (DRM-free)",
            "Dune no DRM",
            "Dune (DeDRM)",
            "Dune (drmfree)",
        ] {
            assert_eq!(hints(free), [], "{free}");
        }
        for digital in ["ComiXology", "Digital", "DigitalHD"] {
            assert_eq!(
                hints(&format!("Batman 001 ({digital})")),
                [Digital],
                "{digital}"
            );
        }
        assert_eq!(hints("Batman 001 (Digital-HD)"), [Digital, HighQuality]);
        for scan in ["PaperScan", "Paper Scan", "Paper-Scans", "Scan", "c2c"] {
            assert_eq!(hints(&format!("Batman 001 ({scan})")), [Scan], "{scan}");
        }
        assert_eq!(parse_release("Batman 1 Paper Scan").title, "batman");
        let pixels = |name: &str| parse_release(name).pixels;
        assert_eq!(pixels("Berserk v01 (1920px)"), Some(1920));
        assert_eq!(pixels("Berserk v01 (1280x1920)"), Some(1920));
        assert_eq!(pixels("Berserk v01 (300px)"), Some(300));
        assert_eq!(pixels("Berserk v01 (6x9)"), None);
        assert_eq!(pixels("Berserk v01 (Xerox)"), None);
    }

    #[test]
    fn panel_data_is_recognised_where_it_is_meant() {
        let hints = |name: &str| parse_release(name).hints.into_iter().collect::<Vec<_>>();
        for tag in [
            "Guided View",
            "Guided-View",
            "GuidedView",
            "Panel View",
            "PanelView",
            "ACBF",
            "Panel-Annotated",
            "Panel Data",
            "Panel Metadata",
        ] {
            for name in [
                format!("Batman 001 (2016) ({tag}).cbz"),
                format!("Batman 001 {tag}.cbz"),
            ] {
                let release = parse_release(&name);
                assert_eq!(release.title, "batman", "{name}");
                assert_eq!(hints(&name), [Hint::Panels], "{name}");
            }
        }
        assert_eq!(hints("Batman 001 (Panels).cbz"), [Hint::Panels]);
        assert_eq!(
            hints("Batman 001 [with panels] (c2c).cbz"),
            [Hint::Panels, Hint::Scan]
        );
        for none in [
            "Batman 001 (No Panels)",
            "Batman 001 (without panels)",
            "Batman 001 (Panel)",
        ] {
            assert_eq!(hints(none), [], "{none}");
        }
        let title = parse_release("Broken Panels 001 (2011).cbz");
        assert_eq!(
            (title.title.as_str(), title.hints.len()),
            ("broken panels", 0)
        );
    }

    #[test]
    fn tags_do_not_lengthen_the_title() {
        for name in [
            "Dune 50th Anniversary Edition",
            "Dune 9780441172719 retail epub",
            "Dune 0441172717 epub",
            "Dune.EPUB.eBook-Some-Group",
            "[Group] Dune [epub]",
            "{Group} Dune - epub",
            "Dune (epub",
        ] {
            assert_eq!(parse_release(name).title, "dune", "{name}");
        }
        assert_eq!(
            parse_release("Dune 97804411727190 epub").title,
            "dune 97804411727190"
        );
        assert_eq!(parse_release("Dune Group-Name").title, "dune group name");
        assert_eq!(
            parse_release("Cloak & Dagger 001").title,
            "cloak and dagger"
        );
        assert_eq!(parse_release(""), Release::default());
        assert_eq!(parse_release("(Digital)").title, "");
        assert_eq!(parse_release("(Digital)").hints.len(), 1);
    }

    #[test]
    fn publishers_are_whole_words_and_never_replace_a_title() {
        let comic = Names {
            titles: vec!["Saga".into()],
            ..Names::default()
        };
        for (publisher, name) in [
            ("Image", "Image-Saga 001"),
            ("Vertical", "Vertical Saga 001"),
            ("New Press", "New.Press-Saga 001"),
            ("DC Comics", "dc-Saga 001"),
            ("Marvel Comics", "MARVEL-Saga 001"),
            ("New World Comics", "New.World-Saga 001"),
        ] {
            assert_eq!(read_as(name, &comic), None);
            let credited = Names {
                publishers: vec![publisher.into()],
                ..comic.clone()
            };
            assert_eq!(read_as(name, &credited).unwrap().title, "saga");
            assert!(read_as("Other-Saga 001", &credited).is_none());
            assert!(read_as("New-Saga 001", &credited).is_none());
            assert!(read_as(name, &book(&["Saga"], &[])).is_none());
        }
        let comic = Names {
            publishers: vec!["Image Comics".into()],
            ..comic
        };
        assert!(read_as("Image-Saga 001", &comic).is_some());
        assert!(read_as("Images-Saga 001", &comic).is_none());
        for title in ["Marvels", "Image", "Image Saga", "Marvel Comics Saga"] {
            let names = Names {
                titles: vec![title.into(), "Saga".into()],
                publishers: vec!["Image".into()],
                ..Names::default()
            };
            assert_eq!(read_as(title, &names).unwrap().title, title.to_lowercase());
        }
        for name in ["Marvels Saga 001", "DC Comics-Batman 001", "Other-Saga 001"] {
            assert_eq!(read_as(name, &comic), None);
        }
        assert_eq!(read_as("Saga.HYBRID.COMIC", &comic).unwrap().title, "saga");
        let trade = read_as(
            "Image Comics-Saga v03 - Devil's Workshop [High Res]",
            &comic,
        )
        .unwrap();
        assert_eq!(range(trade.volume), one(3.0));
        assert!(trade.hints.contains(&Hint::HighQuality));
        for tag in ["Collection", "Collected"] {
            assert_eq!(
                read_as(&format!("Saga v01 [{tag}]"), &comic)
                    .unwrap()
                    .collection,
                Some(EditionKind::Tpb)
            );
        }
    }

    #[test]
    fn short_words_and_numbers_are_not_tags_by_accident() {
        for word in ["it", "st", "version", "abcde12345", "1", "2.0"] {
            assert_eq!(one_word_tag(word), None, "{word}");
        }
        for word in ["1st", "v2.0", "9780441172719"] {
            assert_eq!(one_word_tag(word), Some(Tag::Noise), "{word}");
        }
        assert_eq!(one_word_tag("eng"), Some(Tag::Language("en")));
        assert_eq!(one_word_tag("300px"), Some(Tag::Pixels(300)));
    }

    fn book(titles: &[&str], creators: &[&str]) -> Names {
        let owned = |list: &[&str]| list.iter().map(|s| (*s).to_owned()).collect();
        Names {
            titles: owned(titles),
            creators: owned(creators),
            publishers: vec![],
            is_book: true,
        }
    }

    #[test]
    fn a_dated_scene_suffix_requires_all_of_its_fields() {
        let label = "The Cycle 2.2023.Retail.EPUB.eBook-GROUP";
        assert_eq!(scene_series_end(&tokens(label)), Some(3));
        for malformed in [
            "The Cycle 2.2023.Retail.EPUB.eBook",
            "The Cycle 2.2023.Retail.EPUB.eBook GROUP",
            "The Cycle 2.2023.Retail.EPUB.Other-GROUP",
            "The Cycle 2.2023.Retail.Unknown.eBook-GROUP",
            "The Cycle 2.2023.Unknown.EPUB.eBook-GROUP",
            "The Cycle Book 2.2023.Retail.EPUB.eBook-GROUP",
            "The Cycle #2.2023.Retail.EPUB.eBook-GROUP",
            "The Cycle - 2.2023.Retail.EPUB.eBook-GROUP",
            "Other Title 2.2023.Retail.EPUB.eBook-GROUP",
        ] {
            assert_eq!(scene_series_end(&tokens(malformed)), None, "{malformed}");
        }
        assert_eq!(tag(&tokens("The Illustrated (Edition)"), 0), None);
    }

    #[test]
    fn a_known_title_is_found_with_its_author_anywhere() {
        let dune = book(&["Dune"], &["Frank Herbert"]);
        for name in [
            "Frank Herbert - Dune (1965).epub",
            "Herbert, Frank - Dune",
            "Herbert - Dune",
            "Dune by Frank Herbert",
            "Dune - Frank Herbert [epub]",
            "Dune (Frank Herbert) (epub)",
            "Frank Herbert - Dune 01 - Dune.epub",
        ] {
            let release = read_as(name, &dune).expect(name);
            assert_eq!(
                (release.title.as_str(), release.names_creator, release.bare),
                ("dune", true, None),
                "{name}"
            );
        }
        assert!(!read_as("Dune.epub", &dune).unwrap().names_creator);
        for name in [
            "Dune Messiah",
            "Frank Herbert - Dune Messiah",
            "Frank Herbert - Dune 02 of 6 x Dune Messiah - Children",
            "Dune by Someone Else",
            "Road to Dune",
            "Frank Herbert",
            "",
        ] {
            let read = read_as(name, &dune);
            assert!(
                read.is_none() || read.as_ref().unwrap().bare.is_some(),
                "{name}: {read:?}"
            );
        }
        assert_eq!(read_as("Frank Herbert - Dune Messiah", &dune), None);
        let second = read_as("Frank Herbert - Dune 02 - Dune Messiah.epub", &dune).unwrap();
        assert_eq!(range(second.bare), one(2.0));
        let omens = book(&["Good Omens"], &["Terry Pratchett", "Neil Gaiman"]);
        assert!(read_as("Terry Pratchett & Neil Gaiman - Good Omens", &omens).is_some());
        assert!(read_as("Good Omens by Neil Gaiman and Terry Pratchett", &omens).is_some());
    }

    #[test]
    fn a_book_may_lose_its_subtitle_when_its_author_is_named() {
        let sapiens = book(
            &["Sapiens: A Brief History of Humankind"],
            &["Yuval Noah Harari"],
        );
        assert!(read_as("Sapiens - A Brief History of Humankind", &sapiens).is_some());
        assert!(read_as("Yuval Noah Harari - Sapiens.epub", &sapiens).is_some());
        assert!(read_as("Sapiens (Harari)", &sapiens).is_some());
        assert_eq!(read_as("Sapiens.epub", &sapiens), None);
        let comic = Names {
            is_book: false,
            ..sapiens
        };
        assert_eq!(read_as("Yuval Noah Harari - Sapiens", &comic), None);
    }

    #[test]
    fn a_known_title_settles_what_its_numbers_mean() {
        let names = |title: &str| Names {
            titles: vec![title.into()],
            ..Names::default()
        };
        let number = |name, title| read_as(name, &names(title)).map(|release| range(release.bare));
        assert_eq!(number("Space 1999 001", "Space 1999"), Some(one(1.0)));
        assert_eq!(number("Space 1999 1999 001", "Space 1999"), Some(one(1.0)));
        assert_eq!(number("Batman 66 001", "Batman"), None);
        assert_eq!(number("Batman 66 001", "Batman 66"), Some(one(1.0)));
        assert_eq!(
            number("The Hellboy Omnibus 001", "Hellboy Omnibus"),
            Some(one(1.0))
        );
        assert_eq!(number("Batman 01 Batman", "Batman"), Some(one(1.0)));
        assert_eq!(number("Robin 01 Batman", "Batman"), None);
        assert_eq!(number("Batman 001", "?"), None);
        assert_eq!(number("? 001", "?"), None);
    }
}
