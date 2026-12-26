//! Core domain types and deterministic geometry primitives for Readwan.

use serde::{Deserialize, Serialize};

/// Normalized bounding rectangle in `[0.0, 1.0]` relative to original uncropped page dimensions.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct NormRect {
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
}

impl NormRect {
    pub fn is_valid(&self) -> bool {
        self.x.is_finite()
            && self.y.is_finite()
            && self.w.is_finite()
            && self.h.is_finite()
            && self.x >= 0.0
            && self.y >= 0.0
            && self.w > 0.0
            && self.h > 0.0
            && self.x + self.w <= 1.0001
            && self.y + self.h <= 1.0001
    }

    pub fn area(&self) -> f32 {
        self.w * self.h
    }
}

/// Reading-order direction for panel sequencing and page progression.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ReadingDirection {
    Ltr,
    Rtl,
    VerticalRl,
}

/// Detected comic/manga panel with confidence score.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DetectedPanel {
    pub id: String,
    pub rect: NormRect,
    pub confidence: f32,
}

/// Canonical per-page geometry manifest produced at ingest and consumed by the PWA.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PageGeometryManifest {
    pub page_index: u32,
    pub width: u32,
    pub height: u32,
    pub is_greyscale: bool,
    pub is_spread: bool,
    pub crop_rect: Option<NormRect>,
    pub panels: Vec<DetectedPanel>,
    pub reading_order: Vec<String>,
    pub order_confidence: f32,
    pub detector_version: String,
}

impl PageGeometryManifest {
    /// Guided View auto-activates strictly when panel coverage and order confidence clear safety floors.
    pub fn supports_auto_guided_view(&self, min_confidence: f32) -> bool {
        !self.panels.is_empty()
            && self.panels.len() == self.reading_order.len()
            && self.order_confidence >= min_confidence
            && self.panels.iter().all(|p| p.rect.is_valid() && p.confidence >= min_confidence)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn guided_view_gate_requires_valid_panels_and_confidence() {
        let valid_rect = NormRect { x: 0.05, y: 0.05, w: 0.4, h: 0.4 };
        assert!(valid_rect.is_valid());
        assert!((valid_rect.area() - 0.16).abs() < 1e-6);

        let manifest = PageGeometryManifest {
            page_index: 0,
            width: 1600,
            height: 2400,
            is_greyscale: false,
            is_spread: false,
            crop_rect: Some(NormRect { x: 0.02, y: 0.02, w: 0.96, h: 0.96 }),
            panels: vec![DetectedPanel {
                id: "p0".to_string(),
                rect: valid_rect,
                confidence: 0.92,
            }],
            reading_order: vec!["p0".to_string()],
            order_confidence: 0.91,
            detector_version: "rust-cv-v1".to_string(),
        };
        assert!(manifest.supports_auto_guided_view(0.85));
        assert!(!manifest.supports_auto_guided_view(0.95));
    }
}
