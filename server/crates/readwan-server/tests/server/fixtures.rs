//! Made-up books. Nothing here comes from a real publication.

use std::io::{Cursor, Write};

use zip::{CompressionMethod, ZipWriter, write::SimpleFileOptions};

pub fn zip(entries: &[(&str, &[u8])]) -> Vec<u8> {
    let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
    for (name, data) in entries {
        // Pictures are stored and text is deflated, as real books do it.
        let picture = name.ends_with(".png") || *name == "mimetype";
        let method = if picture { CompressionMethod::Stored } else { CompressionMethod::Deflated };
        zip.start_file(*name, SimpleFileOptions::default().compression_method(method)).unwrap();
        zip.write_all(data).unwrap();
    }
    zip.finish().unwrap().into_inner()
}

/// A white page with two black-framed panels side by side.
pub fn page(width: u32, height: u32, shade: u8) -> Vec<u8> {
    let image = image::GrayImage::from_fn(width, height, |x, y| {
        let (fx, fy) = (x as f32 / width as f32, y as f32 / height as f32);
        let inside = |x0: f32, x1: f32| fx > x0 && fx < x1 && fy > 0.08 && fy < 0.92;
        image::Luma([if inside(0.08, 0.47) || inside(0.53, 0.92) { shade } else { 255 }])
    });
    png(image.into())
}

pub fn png(image: image::DynamicImage) -> Vec<u8> {
    let mut out = Cursor::new(Vec::new());
    image.write_to(&mut out, image::ImageFormat::Png).unwrap();
    out.into_inner()
}

/// `shade` makes one comic different from another.
pub fn comic(pages: usize, shade: u8, comic_info: Option<&str>) -> Vec<u8> {
    let images: Vec<(String, Vec<u8>)> =
        (0..pages).map(|i| (format!("page{}.png", i + 1), page(400, 600, shade.wrapping_add(i as u8)))).collect();
    let mut entries: Vec<(&str, &[u8])> = images.iter().map(|(n, d)| (n.as_str(), d.as_slice())).collect();
    if let Some(xml) = comic_info {
        entries.push(("ComicInfo.xml", xml.as_bytes()));
    }
    zip(&entries)
}

pub fn epub(title: &str, language: &str, progression: &str) -> Vec<u8> {
    let opf = format!(
        r#"<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0">
        <metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>{title}</dc:title>
        <dc:creator>Ada &amp; Olu</dc:creator><dc:language>{language}</dc:language></metadata>
        <manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
        <item id="c1" href="text/one%201.xhtml" media-type="application/xhtml+xml"/>
        <item id="c2" href="text/two.xhtml" media-type="application/xhtml+xml"/>
        <item id="pic" href="cover.png" media-type="image/png" properties="cover-image"/></manifest>
        <spine page-progression-direction="{progression}"><itemref idref="c1"/><itemref idref="c2"/></spine></package>"#
    );
    let nav = br#"<!DOCTYPE html><html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
        <body><nav epub:type="toc"><ol><li><a href="text/one%201.xhtml#top">The&nbsp;Start</a></li></ol></nav></body></html>"#;
    zip(&[
        ("mimetype", b"application/epub+zip"),
        (
            "META-INF/container.xml",
            br#"<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles>
                <rootfile full-path="OEBPS/book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>"#,
        ),
        ("OEBPS/book.opf", opf.as_bytes()),
        ("OEBPS/nav.xhtml", nav),
        ("OEBPS/text/one 1.xhtml", b"<html><body><p>One</p></body></html>"),
        ("OEBPS/text/two.xhtml", format!("<html><body>{}</body></html>", "<p>Two</p>".repeat(20)).as_bytes()),
        ("OEBPS/cover.png", &page(300, 450, 90)),
    ])
}

pub fn pdf() -> Vec<u8> {
    pdf_page(0, 200_000)
}

pub fn pdf_page(shade: u8, padding: usize) -> Vec<u8> {
    use lopdf::{Document, Object, Stream, dictionary};
    let mut doc = Document::with_version("1.5");
    let pages = doc.new_object_id();
    let mut content = format!("{} g 0 0 100 100 re f\n", f32::from(shade) / 255.).into_bytes();
    content.extend(std::iter::repeat_n(b' ', padding));
    let stream = doc.add_object(Stream::new(dictionary! {}, content));
    let page = doc.add_object(dictionary! {
        "Type"=>"Page", "Parent"=>pages, "Contents"=>stream,
        "MediaBox"=>vec![0.into(),0.into(),200.into(),300.into()]
    });
    doc.set_object(pages, dictionary! {"Type"=>"Pages","Kids"=>vec![Object::Reference(page)],"Count"=>1});
    let root = doc.add_object(dictionary! {"Type"=>"Catalog", "Pages"=>pages});
    doc.trailer.set("Root", root);
    let mut bytes = Vec::new();
    doc.save_to(&mut bytes).unwrap();
    bytes
}
