//! Windows-only backends: DXGI Desktop Duplication capture and Media Foundation H.264.
//! Both are optional: callers fall back to GDI capture and OpenH264 on any error.

pub mod dxgi;
pub mod mf;
