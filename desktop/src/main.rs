#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

#[cfg(target_os = "macos")]
mod mac;

#[cfg(target_os = "macos")]
fn main() {
    mac::run();
}

#[cfg(not(target_os = "macos"))]
fn main() {
    rfd::MessageDialog::new()
        .set_description("此平台尚未验证沙盒与后台管理，不启动本地模型。")
        .show();
}
