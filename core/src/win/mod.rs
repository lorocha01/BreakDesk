//! Windows-only backends: DXGI Desktop Duplication capture and Media Foundation H.264 (both
//! optional: callers fall back to GDI capture and OpenH264 on any error), the block of the
//! physical mouse and keyboard, the capture of the keyboard for the remote screen, the system volume, the monitor resolution and the channel to the
//! BreakDesk service.

pub mod block;
pub mod desktop;
pub mod display;
pub mod dxgi;
pub mod instance;
pub mod keys;
pub mod mf;
pub mod pipe;
pub mod service;
pub mod volume;
