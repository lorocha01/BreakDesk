//! Windows-only backends: DXGI Desktop Duplication capture and Media Foundation H.264 (both
//! optional: callers fall back to GDI capture and OpenH264 on any error), the block of the
//! physical mouse and keyboard, the system volume and the monitor resolution.

pub mod block;
pub mod display;
pub mod dxgi;
pub mod instance;
pub mod mf;
pub mod volume;
