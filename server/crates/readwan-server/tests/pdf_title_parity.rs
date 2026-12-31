//! Check the shelf and the acquisition verifier against the same PDF bytes.
#[allow(dead_code)]
#[path = "server/common.rs"]
mod common;

use common::Instance;
use lopdf::{Document, Object, Stream, dictionary};
use readwan_acquire::{types::FormatFamily, verifier::inspect_book};

fn river(info_title: &str, indirect: bool) -> Vec<u8> {
    let mut doc = Document::with_version("1.7");
    let pages = doc.new_object_id();
    let font = doc.add_object(dictionary! {"Type"=>"Font", "Subtype"=>"Type1", "BaseFont"=>"Helvetica"});
    let mut kids = Vec::new();
    for text in ["The Project Gutenberg eBook of Sea", "Notes", "Sea", "Imprint", "Sea: Poems", "Chapter One"] {
        let color = if text == "Sea: Poems" { "0 0 1" } else { "1 0 0" };
        let content = format!("{color} rg 0 0 420 640 re f BT /F1 14 Tf 25 560 Td 0 g ({text}) Tj ET");
        let stream = doc.add_object(Stream::new(dictionary! {}, content.into_bytes()));
        let page = doc.add_object(dictionary! {"Type"=>"Page", "Parent"=>pages, "Contents"=>stream});
        kids.push(page.into());
    }
    doc.set_object(pages, dictionary! {
        "Type"=>"Pages", "Kids"=>kids, "Count"=>6,
        "Resources"=>dictionary! {"Font"=>dictionary! {"F1"=>font}},
        "MediaBox"=>vec![0.into(),0.into(),420.into(),640.into()]
    });
    let xml = br#"<x:xmpmeta xmlns:x="adobe:ns:meta/">
        <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
          <rdf:Description xmlns:dc="http://purl.org/dc/elements/1.1/">
            <dc:creator><rdf:Seq><rdf:li>Jo Park</rdf:li></rdf:Seq></dc:creator>
            <dc:title><rdf:Alt><rdf:li xml:lang="x-default">Sea</rdf:li></rdf:Alt></dc:title>
          </rdf:Description>
        </rdf:RDF></x:xmpmeta>"#;
    let metadata = doc.add_object(Stream::new(dictionary! {"Type"=>"Metadata","Subtype"=>"XML"}, xml.to_vec()));
    let catalog = doc.add_object(dictionary! {"Type"=>"Catalog", "Pages"=>pages, "Metadata"=>metadata});
    let text = Object::string_literal(info_title);
    let title = if indirect { Object::Reference(doc.add_object(text)) } else { text };
    let info = doc.add_object(dictionary! {"Title"=>title});
    doc.trailer.set("Info", info);
    doc.trailer.set("Root", catalog);
    let mut bytes = Vec::new();
    doc.save_to(&mut bytes).unwrap();
    bytes
}

async fn check_named(filename: &str, bytes: &[u8]) -> Option<String> {
    let app = Instance::local(&[]).await;
    let id = app.add(filename, bytes).await;
    let list = app.json("/api/library?q=Sea", &[]).await;
    assert_eq!(list["items"][0]["title"], "Sea");
    let cover = app.get(&format!("/api/editions/{id}/cover"), &[]).await;
    let (_, book) = inspect_book(&app.library().join(filename), FormatFamily::Book, None).unwrap();
    assert_eq!(book.title, "Sea");
    assert_eq!(list["items"][0]["creator"].as_str(), book.author.as_deref());
    for bytes in [cover.body.as_ref(), book.cover_png.as_deref().unwrap()] {
        let image = image::load_from_memory(bytes).unwrap().to_rgb8();
        let pixel = image.get_pixel(100, 100);
        assert!(pixel[2] > 230 && pixel[0] < 20, "only Page 5 is blue: {pixel:?}");
    }
    book.author
}

#[tokio::test]
async fn xmp_wins_over_a_filename_or_a_catalogue_placeholder() {
    for (name, title) in [("stem", "River"), ("prefix", "The Project Gutenberg eBook of Untitled")] {
        for indirect in [false, true] {
            let author = check_named("River.pdf", &river(title, indirect)).await;
            assert_eq!(author.as_deref(), Some("Jo Park"));
        }
        if let Some(folder) = std::env::var_os("READWAN_PDF_FIXTURES") {
            let path = std::path::PathBuf::from(folder).join(format!("fixture-{name}.pdf"));
            check_named("River.pdf", &std::fs::read(path).unwrap()).await;
        }
    }
    check_named("Jane Doe - River (2020).pdf", &river("Jane Doe - River", false)).await;
    check_named("Jane Doe - River (2020).pdf", &river("Jane Doe - River (2020)", false)).await;
}

#[test]
fn browser_and_verifier_choose_the_same_title() {
    use readwan_acquire::verifier::pdf_embedded_title;
    let inputs = [
        "", "  ", "River", "RIVER", "River.pdf", "Jane Doe - River (2020)", "Unknown", "Document",
        "Microsoft Word - Draft", "The Project Gutenberg eBook of Untitled",
        "The Project Gutenberg eBook #12345: Document", "THE PROJECT GUTENBERG EBOOK OF 1984",
        "1. Introduction", "The Project Gutenberg eBook #12345: Ocean",
    ];
    for (stem, fallback) in [("River", "River"), ("Jane Doe - River (2020)", "Jane Doe - River")] {
        let titles: Vec<_> = inputs.iter().map(|title| {
            let doc = Document::load_mem(&river(title, true)).unwrap();
            pdf_embedded_title(&doc, stem).unwrap()
        }).collect();
        let script = format!(
            "import {{ pdfTitle }} from './web/app/src/publication.ts';\
             console.log(JSON.stringify(input.map(infoTitle => pdfTitle({{ infoTitle, xmpTitle: 'Sea' }}, {:?}, {:?}))));",
            fallback, stem
        );
        if let Some(browser) = common::typescript(&script, &serde_json::json!(inputs)) {
            assert_eq!(browser, serde_json::json!(titles), "stem={stem}");
        }
    }
}
