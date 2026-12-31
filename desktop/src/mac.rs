use rfd::{FileDialog, MessageButtons, MessageDialog, MessageDialogResult};
use serde_json::{json, Value};
use std::{
    fs,
    io::{BufRead, BufReader, Write},
    os::unix::net::UnixStream,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::Duration,
};
use tauri::{
    menu::MenuBuilder, tray::TrayIconBuilder, AppHandle, Manager, WebviewUrl, WebviewWindowBuilder,
};

fn confirm(text: &str) -> bool {
    MessageDialog::new()
        .set_title("Bot Workbench")
        .set_description(text)
        .set_buttons(MessageButtons::OkCancel)
        .show()
        == MessageDialogResult::Ok
}

fn request(stream: &mut UnixStream, verb: &str) -> Option<Value> {
    stream
        .set_read_timeout(Some(Duration::from_secs(if verb == "status" {
            3
        } else {
            65
        })))
        .ok()?;
    writeln!(stream, "{}", json!({"id":1, "verb":verb})).ok()?;
    let mut line = String::new();
    BufReader::new(stream).read_line(&mut line).ok()?;
    let response: Value = serde_json::from_str(&line).ok()?;
    response["ok"].as_bool()?.then(|| response["data"].clone())
}

fn web_port(status: &Value) -> Option<u16> {
    let v = &status["webPort"];
    let port = if let Some(text) = v.as_str() {
        text.parse().ok()?
    } else {
        u16::try_from(v.as_u64()?).ok()?
    };
    (port != 0).then_some(port)
}

fn probe(root: &Path) -> Option<(UnixStream, Value)> {
    let mut stream = UnixStream::connect(root.join(".bot/gateway.sock")).ok()?;
    let status = request(&mut stream, "status")?;
    let pid: Value = serde_json::from_slice(&fs::read(root.join(".bot/gateway.pid")).ok()?).ok()?;
    if status["cwd"].as_str()? != root.to_str()?
        || status["pid"].as_u64()? != pid["pid"].as_u64()?
        || status["webHost"] != "127.0.0.1"
        || status["draining"] != false
    {
        return None;
    }
    web_port(&status)?;
    Some((stream, status))
}

fn setting(app: &AppHandle) -> Option<PathBuf> {
    let dir = app.path().app_config_dir().ok()?;
    fs::create_dir_all(&dir).ok()?;
    Some(dir.join("workspace"))
}

fn choose(app: &AppHandle) -> Option<PathBuf> {
    let mut root = FileDialog::new()
        .set_title("选择可信工作目录（包含 .bot 的父目录）")
        .pick_folder()?
        .canonicalize()
        .ok()?;
    if root.ends_with(".bot") {
        root.pop();
    }
    if root.join(".bot").is_symlink()
        || !confirm(&format!(
            "使用 {}？请仅选择可信目录。",
            root.join(".bot").display()
        ))
    {
        return None;
    }
    fs::write(setting(app)?, root.to_str()?).ok()?;
    Some(root)
}

fn action(app: &AppHandle, id: &str) -> Option<()> {
    if id == "quit" {
        app.exit(0);
        return Some(());
    }
    if id == "hide" {
        if let Some(window) = app.get_webview_window("desk") {
            window.hide().ok()?;
        }
        return Some(());
    }
    let saved = fs::read_to_string(setting(app)?).ok().map(PathBuf::from);
    let root = if id == "choose" || saved.is_none() {
        let root = choose(app)?;
        if let Some(window) = app.get_webview_window("desk") {
            window.destroy().ok()?;
        }
        root
    } else {
        saved?
    };
    if root.canonicalize().ok()? != root || root.join(".bot").is_symlink() {
        return None;
    }
    let mut live = probe(&root);
    if id == "stop" {
        let (mut stream, status) = live?;
        if confirm(&format!(
            "停止 {} 的 Gateway (PID {})？将等待当前任务排空。系统托管的服务可能自动重启。",
            root.display(),
            status["pid"]
        )) {
            std::thread::spawn(move || {
                if request(&mut stream, "drain-stop").is_none() {
                    MessageDialog::new()
                        .set_description("无法确认停止，请检查 gateway status")
                        .show();
                }
            });
        }
        return Some(());
    }
    if live.is_none() {
        if root.join(".bot/gateway.sock").exists() || root.join(".bot/gateway.pid").exists() {
            return None;
        }
        if !confirm(&format!(
            "启动 {} 下的本机 Gateway？关闭工作台后继续运行。",
            root.display()
        )) {
            return Some(());
        }
        let exe = std::env::current_exe().ok()?.with_file_name("bot");
        let mut child = Command::new(exe)
            .current_dir(&root)
            .args(["gateway", "start", "--foreground", "--host", "127.0.0.1"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .ok()?;
        for _ in 0..100 {
            if child.try_wait().ok()?.is_some() {
                return None;
            }
            std::thread::sleep(Duration::from_millis(100));
            live = probe(&root);
            if live.is_some() {
                break;
            }
        }
        std::thread::spawn(move || {
            let _ = child.wait();
        });
    }
    let (_, status) = live?;
    let port = web_port(&status)?;
    let url: tauri::Url = format!("http://127.0.0.1:{port}/?desktop=1#/chat").parse().ok()?;
    if let Some(window) = app.get_webview_window("desk") {
        window.show().ok()?;
        window.set_focus().ok()?;
        if window.url().ok()?.origin() == url.origin() {
            // Keep the existing WebView, session attachment and draft alive.
            window.eval("location.hash = '/chat'").ok()?;
            return Some(());
        }
        window.destroy().ok()?;
    }
    let origin = url.origin();
    let window = WebviewWindowBuilder::new(app, "desk", WebviewUrl::External(url))
        .disable_drag_drop_handler()
        .title("Bot Workbench")
        .inner_size(1240., 840.)
        .on_page_load(|_, payload| {
            if matches!(payload.event(), tauri::webview::PageLoadEvent::Finished) {
                eprintln!("Workbench page loaded");
            }
        })
        .on_navigation(move |dest| dest.origin() == origin)
        .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
        .build()
        .ok()?;
    let handle = window.clone();
    window.on_window_event(move |event| {
        if let tauri::WindowEvent::CloseRequested { api, .. } = event {
            api.prevent_close();
            let _ = handle.hide();
        }
    });
    Some(())
}

fn dispatch(app: &AppHandle, id: &str) {
    if action(app, id).is_none() {
        MessageDialog::new().set_description("未连接。请检查工作目录、gateway status、127.0.0.1 监听与 PID 文件。不会覆盖已有实例。").show();
    }
}

pub fn run() {
    tauri::Builder::default()
        .setup(|app| {
            let menu = MenuBuilder::new(app)
                .text("open", "启动或重新连接工作台")
                .text("choose", "设置工作目录…")
                .text("hide", "隐藏窗口，继续后台")
                .separator()
                .text("stop", "停止当前后台…")
                .text("quit", "退出工作台，保留后台")
                .build()?;
            TrayIconBuilder::new()
                .icon(app.default_window_icon().unwrap().clone())
                .menu(&menu)
                .on_menu_event(|app, event| dispatch(app, event.id.as_ref()))
                .build(app)?;
            dispatch(app.handle(), "open");
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("desktop startup failed");
}
