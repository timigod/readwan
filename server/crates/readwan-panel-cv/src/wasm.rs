//! Single worker, one page at a time. Both buffers belong to Rust. The caller
//! fills the input before detect(), then reads the result before the next call.
use super::{LumaImage, PageContext, WORKING_LONG_EDGE, detect_page};
use readwan_core::ReadingDirection;
use std::cell::RefCell;

thread_local! {
    static INPUT: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
    static OUTPUT: RefCell<Vec<f32>> = const { RefCell::new(Vec::new()) };
}

#[unsafe(no_mangle)]
pub extern "C" fn input(width: u32, height: u32) -> *mut u8 {
    if width.max(height) > WORKING_LONG_EDGE || width.min(height) == 0 {
        return std::ptr::null_mut();
    }
    INPUT.with_borrow_mut(|bytes| {
        bytes.resize((width * height * 4) as usize, 0);
        bytes.as_mut_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn detect(width: u32, height: u32, rtl: bool) -> *const f32 {
    let luma = INPUT.with_borrow(|rgba| {
        rgba.as_chunks::<4>().0.iter().map(|&[r, g, b, _]| super::luma_of(r, g, b)).collect()
    });
    let Some(image) = LumaImage::new(width, height, luma) else {
        return std::ptr::null();
    };
    let page = detect_page(
        &image,
        &PageContext {
            width,
            height,
            page_index: 0,
            direction: if rtl {
                ReadingDirection::Rtl
            } else {
                ReadingDirection::Ltr
            },
            is_greyscale: true,
            is_spread: false,
            crop_rect: None,
        },
    );
    OUTPUT.with_borrow_mut(|out| {
        out.clear();
        out.extend([page.panels.len() as f32, page.order_confidence]);
        // detect_page already returns panels in reading order.
        for panel in page.panels {
            let r = panel.rect;
            out.extend([r.x, r.y, r.w, r.h, panel.confidence]);
        }
        out.as_ptr()
    })
}
