//! Local, bounded thumbnails. Never hand untrusted SVG or external links to a reader.
use image::{ImageFormat, ImageReader, Limits};
use readwan_archive::page_image::MAX_ANALYSED_PIXELS as MAX_PIXELS;
use std::{io::Cursor, path::Path};

const EDGE: u32 = 640;

fn reader(data: &[u8]) -> Option<ImageReader<Cursor<&[u8]>>> {
    let mut reader = ImageReader::new(Cursor::new(data))
        .with_guessed_format()
        .ok()?;
    let mut limits = Limits::default();
    limits.max_alloc = Some(MAX_PIXELS * 4);
    reader.limits(limits);
    Some(reader)
}

fn dimensions(data: &[u8]) -> Option<ImageFormat> {
    let source = reader(data)?;
    let format = source.format()?;
    let (w, h) = source.into_dimensions().ok()?;
    (1..=MAX_PIXELS)
        .contains(&(u64::from(w) * u64::from(h)))
        .then_some(format)
}

pub(super) fn image(data: &[u8]) -> Option<Vec<u8>> {
    dimensions(data)?;
    let cover = reader(data)?.decode().ok()?.thumbnail(EDGE, EDGE);
    let mut bytes = Cursor::new(Vec::new());
    cover.write_to(&mut bytes, ImageFormat::Png).ok()?;
    Some(bytes.into_inner())
}

pub(super) fn svg(data: &[u8]) -> Option<Vec<u8>> {
    use resvg::{tiny_skia, usvg};
    // The default resolver opens local paths. Accept only bounded inline
    // bitmap data. Nested documents, filesystem and network references are off.
    let resolvers = usvg::Resolvers {
        image_href: usvg::ImageHrefResolver {
            resolve_string: Box::new(|_, _, _| None),
            resolve_data: Box::new(|_, bytes, _, _| match dimensions(&bytes)? {
                ImageFormat::Jpeg => Some(usvg::ImageKind::JPEG(bytes)),
                ImageFormat::Png => Some(usvg::ImageKind::PNG(bytes)),
                ImageFormat::WebP => Some(usvg::ImageKind::WEBP(bytes)),
                _ => None,
            }),
        },
    };
    let doc = super::inspect::xml(data).ok()?;
    let tree = usvg::Tree::from_xmltree(&doc, &Default::default(), &resolvers).ok()?;
    if tree.root().children().is_empty() {
        return None;
    }
    let size = tree.size();
    let scale = EDGE as f32 / size.width().max(size.height());
    let mut bitmap = tiny_skia::Pixmap::new(
        (size.width() * scale).round() as u32,
        (size.height() * scale).round() as u32,
    )?;
    resvg::render(
        &tree,
        tiny_skia::Transform::from_scale(scale, scale),
        &mut bitmap.as_mut(),
    );
    bitmap.encode_png().ok()
}

pub(super) fn pdf(path: &Path, index: usize) -> Option<Vec<u8>> {
    use hayro::{
        PixmapSettings, RenderCache, hayro_syntax::Pdf, vello_cpu::color::palette::css::WHITE,
    };
    let doc = Pdf::new(std::fs::read(path).ok()?).ok()?;
    let page = doc.pages().get(index)?;
    let (w, h) = page.render_dimensions();
    let scale = EDGE as f32 / w.max(h);
    if !(1.0..=641.0).contains(&(w * scale)) || !(1.0..=641.0).contains(&(h * scale)) {
        return None;
    }
    let settings = PixmapSettings {
        x_scale: scale,
        y_scale: scale,
        bg_color: WHITE,
    };
    hayro::render(
        page,
        &RenderCache::new(),
        &Default::default(),
        &Default::default(),
        &settings,
    )
    .into_png()
    .ok()
}
