//! Preserve the PDF sample encoding. A calibrated space can be represented
//! by a matrix/TRC ICC profile without converting or quantizing the pixels.
use super::{Dictionary, Document, ExtendedColorType, Object, decoded};

pub(super) struct Color {
    pub kind: ExtendedColorType,
    pub profile: Option<Vec<u8>>,
    pub palette: Option<Vec<u8>>,
}

fn device(name: &[u8]) -> Option<ExtendedColorType> {
    match name {
        b"DeviceRGB" => Some(ExtendedColorType::Rgb8),
        b"DeviceGray" => Some(ExtendedColorType::L8),
        _ => None,
    }
}

pub(super) fn space(doc: &Document, value: &Object, indexed: bool) -> Option<Color> {
    let resolve = |v| doc.dereference(v).ok().map(|(_, obj)| obj);
    let value = resolve(value)?;
    if let Object::Name(name) = value {
        return Some(Color {
            kind: device(name)?,
            profile: None,
            palette: None,
        });
    }
    let (name, args) = value.as_array().ok()?.split_first()?;
    let (kind, profile) = match (resolve(name)?.as_name().ok()?, args) {
        (b"ICCBased", [profile]) => {
            let stream = resolve(profile)?.as_stream().ok()?;
            let dict = &stream.dict;
            let (kind, signature) = match dict.get_deref(b"N", doc).ok()?.as_i64().ok()? {
                1 => (ExtendedColorType::L8, b"GRAY"),
                3 => (ExtendedColorType::Rgb8, b"RGB "),
                _ => return None,
            };
            if dict.has(b"Alternate")
                && device(dict.get_deref(b"Alternate", doc).ok()?.as_name().ok()?)? != kind
            {
                return None;
            }
            if dict.has(b"Range") {
                let values = dict.get_deref(b"Range", doc).ok()?.as_array().ok()?;
                if values.len() != 2 * kind.channel_count() as usize {
                    return None;
                }
                for (i, v) in values.iter().enumerate() {
                    if resolve(v)?.as_float().ok()? != (i % 2) as f32 {
                        return None;
                    }
                }
            }
            let bytes = decoded(doc, stream, 4 << 20)?;
            if bytes.len() < 132
                || bytes.get(36..40)? != b"acsp"
                || bytes.get(16..20)? != signature
                || u32::from_be_bytes(bytes[..4].try_into().ok()?) as usize != bytes.len()
            {
                return None;
            }
            (kind, bytes)
        }
        (name @ (b"CalRGB" | b"CalGray"), [params]) => {
            let gray = name == b"CalGray";
            let profile = calibrated(doc, resolve(params)?.as_dict().ok()?, gray)?;
            (
                if gray {
                    ExtendedColorType::L8
                } else {
                    ExtendedColorType::Rgb8
                },
                profile,
            )
        }
        (b"Indexed", [base, high, lookup]) if indexed => {
            let mut base = space(doc, base, false)?;
            let entries = u8::try_from(resolve(high)?.as_i64().ok()?).ok()? as usize + 1;
            let len = entries * base.kind.channel_count() as usize;
            let table = match resolve(lookup)? {
                Object::String(s, _) if s.len() == len => s.clone(),
                Object::Stream(s) => decoded(doc, s, len)?,
                _ => return None,
            };
            if table.len() != len {
                return None;
            }
            base.palette = Some(table);
            return Some(base);
        }
        _ => return None,
    };
    Some(Color {
        kind,
        profile: Some(profile),
        palette: None,
    })
}

fn calibrated(doc: &Document, params: &Dictionary, gray: bool) -> Option<Vec<u8>> {
    let numbers = |key: &[u8], defaults: &[f64]| -> Option<Vec<f64>> {
        if !params.has(key) {
            return Some(defaults.to_vec());
        }
        let value = params.get_deref(key, doc).ok()?;
        let values = match value {
            Object::Array(values) => values.as_slice(),
            _ => std::slice::from_ref(value),
        };
        if values.len() != defaults.len() {
            return None;
        }
        values
            .iter()
            .map(|v| doc.dereference(v).ok()?.1.as_float_f64().ok())
            .collect()
    };
    let white = numbers(b"WhitePoint", &[0.; 3])?;
    if !(white[0] > 0. && white[1] == 1. && white[2] > 0.)
        || numbers(b"BlackPoint", &[0.; 3])? != [0.; 3]
    {
        return None;
    }
    let gamma = numbers(b"Gamma", if gray { &[1.] } else { &[1.; 3] })?;
    let matrix = numbers(b"Matrix", &[1., 0., 0., 0., 1., 0., 0., 0., 1.])?;
    // Bradford chromatic adaptation into the D50 profile connection space.
    const D50: [f64; 3] = [0.9642, 1., 0.8249];
    let bradford = |v: &[f64]| {
        [
            0.8951 * v[0] + 0.2664 * v[1] - 0.1614 * v[2],
            -0.7502 * v[0] + 1.7135 * v[1] + 0.0367 * v[2],
            0.0389 * v[0] - 0.0685 * v[1] + 1.0296 * v[2],
        ]
    };
    let adapt = |v: &[f64]| {
        let [l, m, s] =
            std::array::from_fn(|i| bradford(v)[i] * bradford(&D50)[i] / bradford(&white)[i]);
        [
            0.9869929 * l - 0.1470543 * m + 0.1599627 * s,
            0.4323053 * l + 0.5183603 * m + 0.0492912 * s,
            -0.0085287 * l + 0.0400428 * m + 0.9684867 * s,
        ]
    };
    let xyz = |v: [f64; 3]| -> Option<Vec<u8>> {
        let mut data = b"XYZ \0\0\0\0".to_vec();
        for n in v {
            if !(-32768.0..32768.0).contains(&n) {
                return None;
            }
            data.extend(((n * 65536.).round() as i32).to_be_bytes());
        }
        Some(data)
    };
    let mut tags = vec![(b"wtpt", xyz(D50)?)];
    for (i, g) in gamma.into_iter().enumerate() {
        if !(1. / 256. ..256.).contains(&g) {
            return None;
        }
        let mut curve = b"curv\0\0\0\0\0\0\0\x01".to_vec();
        curve.extend(((g * 256.).round() as u16).to_be_bytes());
        if gray {
            tags.push((b"kTRC", curve));
        } else {
            tags.push(([b"rTRC", b"gTRC", b"bTRC"][i], curve));
            tags.push((
                [b"rXYZ", b"gXYZ", b"bXYZ"][i],
                xyz(adapt(&matrix[3 * i..]))?,
            ));
        }
    }
    let mut desc = b"desc\0\0\0\0\0\0\0\x04PDF\0".to_vec();
    desc.extend([0; 78]);
    tags.push((b"desc", desc));
    tags.push((b"cprt", b"text\0\0\0\0PDF\0".to_vec()));
    let mut out = vec![0; 132 + 12 * tags.len()];
    out[8..12].copy_from_slice(&[2, 0x10, 0, 0]);
    out[12..16].copy_from_slice(b"mntr");
    out[16..20].copy_from_slice(if gray { b"GRAY" } else { b"RGB " });
    out[20..24].copy_from_slice(b"XYZ ");
    out[24..30].copy_from_slice(&[7, 208, 0, 1, 0, 1]);
    out[36..40].copy_from_slice(b"acsp");
    out[68..80].copy_from_slice(&xyz(D50)?[8..]);
    out[128..132].copy_from_slice(&(tags.len() as u32).to_be_bytes());
    for (i, (name, data)) in tags.into_iter().enumerate() {
        let at = 132 + i * 12;
        let offset = out.len() as u32;
        out[at..at + 4].copy_from_slice(name);
        out[at + 4..at + 8].copy_from_slice(&offset.to_be_bytes());
        out[at + 8..at + 12].copy_from_slice(&(data.len() as u32).to_be_bytes());
        out.extend(data);
        out.resize(out.len().next_multiple_of(4), 0);
    }
    let len = out.len() as u32;
    out[..4].copy_from_slice(&len.to_be_bytes());
    Some(out)
}
