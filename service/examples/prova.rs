//! Checks the installed service on a real Windows, from the place of the app: the service only
//! talks to a program called BreakDesk.exe in its own folder (see `prova` in
//! .github/workflows/release.yml, which puts this one there for a moment). It locks the screen
//! and asks for a restart, cancelling it right after: not for a computer in use.

#[cfg(not(windows))]
fn main() {}

#[cfg(windows)]
fn main() {
    windows_only::run();
}

#[cfg(windows)]
mod windows_only {
    use std::path::Path;
    use std::time::{Duration, Instant};

    use breakdesk_core::capture::{open_capturer, Frame};
    use breakdesk_core::convert::PixelOrder;
    use breakdesk_core::files;
    use breakdesk_core::identity::Identity;
    use breakdesk_core::input::{InputCmd, InputHandle};
    use breakdesk_core::ipc::{Comeback, ServiceMsg, Unattended};
    use breakdesk_core::win::{desktop, keys, pipe, service};
    use windows::core::w;
    use windows::Win32::UI::HiDpi::*;
    use windows::Win32::UI::WindowsAndMessaging::{
        FindWindowW, GetForegroundWindow, GetWindowTextW,
    };

    fn wait(what: &str, secs: u64, mut ok: impl FnMut() -> bool) -> bool {
        let end = Instant::now() + Duration::from_secs(secs);
        while Instant::now() < end {
            if ok() {
                println!("PASS {what}");
                return true;
            }
            std::thread::sleep(Duration::from_millis(200));
        }
        println!("FAIL {what}");
        false
    }

    /// Different values in the image: a black frame has one.
    fn save(f: &Frame, path: &Path) -> usize {
        let (w, h) = (f.width as u32, f.height as u32);
        let mut out = b"BM".to_vec();
        for v in [54 + w * h * 4, 0, 54, 40, w, h.wrapping_neg()] {
            out.extend(v.to_le_bytes());
        }
        out.extend([1, 0, 32, 0]);
        out.extend([0; 24]);
        let mut seen = std::collections::HashSet::new();
        for row in f.data.chunks(f.stride).take(f.height) {
            for p in row[..f.width * 4].chunks(4) {
                let p = match f.order {
                    PixelOrder::Bgra => [p[0], p[1], p[2], 255],
                    _ => [p[2], p[1], p[0], 255],
                };
                seen.insert(p);
                out.extend(p);
            }
        }
        // Sketch for the log: brightness, 64 x 18.
        for y in 0..18 {
            let line: String = (0..64)
                .map(|x| {
                    let i = (y * f.height / 18) * f.stride + (x * f.width / 64) * 4;
                    let v = f.data[i..i + 3].iter().map(|b| *b as usize).sum::<usize>();
                    [' ', '.', ':', '+', '*', '#', '@', '@'][v * 7 / 765]
                })
                .collect();
            println!("  |{line}|");
        }
        std::fs::write(path, out).unwrap();
        seen.len()
    }

    fn shot(name: &str) -> bool {
        // Same as the session does: opens again after an error.
        for _ in 0..25 {
            let r = open_capturer(0).and_then(|mut c| {
                for _ in 0..10 {
                    c.capture()?;
                    std::thread::sleep(Duration::from_millis(100));
                }
                let colors = save(c.capture()?, &Path::new("provas").join(name));
                Ok((c.backend(), colors))
            });
            match r {
                Ok((backend, colors)) => {
                    println!("  {name}: {backend}, {colors} cores");
                    if colors > 1 {
                        return true;
                    }
                }
                Err(e) => println!("  {name}: {e:#}"),
            }
            std::thread::sleep(Duration::from_millis(400));
        }
        false
    }

    fn locked() -> bool {
        desktop::input_desktop().as_deref() != Some("Default")
    }

    pub fn run() {
        std::fs::create_dir_all("provas").unwrap();
        let _ =
            unsafe { SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) };
        let mut ok = true;
        ok &= wait("o serviço responde", 20, || {
            match service::call(ServiceMsg::Status) {
                Ok(s) => {
                    println!("  versão {}, servidor: {}", s.version, s.is_server);
                    true
                }
                Err(e) => {
                    println!("  {e:#}");
                    false
                }
            }
        });

        if !ok {
            std::process::exit(1);
        }

        ok &= wait(
            "arquivo recebido fica marcado como vindo de fora",
            1,
            || {
                let f = std::env::temp_dir().join("prova-recebido.txt");
                std::fs::write(&f, b"x").unwrap();
                files::mark_as_received(&f);
                let zone = std::fs::read_to_string(format!("{}:Zone.Identifier", f.display()));
                zone.is_ok_and(|z| z.contains("ZoneId=3")) && std::fs::read(&f).unwrap() == b"x"
            },
        );
        ok &= wait("pastas do BreakDesk fora do alcance da sessão", 1, || {
            let own = std::path::PathBuf::from(std::env::var("LOCALAPPDATA").unwrap());
            let server = own.join("BreakDesk").join("Servidor");
            std::fs::create_dir_all(&server).unwrap();
            let p = files::Protected::of_this_computer(None);
            let full = server.display().to_string();
            // Outra grafia, prefixo longo, pasta compartilhada do disco e atalho de pasta.
            let link = std::env::temp_dir().join("prova-atalho");
            let _ = std::fs::remove_dir(&link);
            let _ = std::process::Command::new("cmd")
                .args(["/c", "mklink", "/J"])
                .args([&link, &server])
                .output();
            let names = [
                full.clone(),
                full.to_uppercase(),
                format!(r"\\?\{full}"),
                full.replacen("C:", r"\\localhost\C$", 1),
                format!(r"{full}\config.json"),
                link.display().to_string(),
            ];
            let mut all = true;
            for n in &names {
                let covered = p.covers(std::path::Path::new(n));
                println!("  {covered}: {n}");
                all &= covered;
            }
            let _ = std::fs::remove_dir(&link);
            all && !p.covers(&own) && !p.covers(&std::env::temp_dir())
        });

        let key = Identity::from_seed([7; 32]).export();
        ok &= wait("recebe a configuração", 1, || {
            service::call(ServiceMsg::Configure(Unattended {
                key: key.clone(),
                server_url: "http://localhost:8080".into(),
                name: "Prova".into(),
                permanent_hash: Some("$argon2id$prova".into()),
                allowed_device_ids: vec![],
                force_relay: false,
                fps: 30,
            }))
            .is_ok()
        });
        ok &= wait("recusa atualização sem assinatura", 1, || {
            let r = service::update(b"MZ", "nada");
            println!("  {r:?}");
            r.is_err()
        });

        ok &= wait("canal que não é do sistema é recusado", 1, || {
            let name = r"\\.\pipe\breakdesk-impostor";
            let mut l = pipe::Listener::new(name, "D:P(A;;GA;;;WD)").unwrap();
            let twice = pipe::Listener::new(name, "D:P(A;;GA;;;WD)").is_err();
            // Accepted or already gone: both are fine.
            let t = std::thread::spawn(move || l.accept().map(drop));
            let trusted = pipe::connect(name, true).map(drop);
            println!("  nome repetido recusado: {twice}; conexão: {trusted:?}");
            println!("  do outro lado: {:?}", t.join().unwrap());
            twice && trusted.is_err()
        });

        // Normal desktop, through the helper.
        ok &= wait("captura da área de trabalho", 1, || {
            shot("1-area-de-trabalho.bmp")
        });
        let mut relay = service::InputRelay::default();
        ok &= wait("o auxiliar recebe o mouse e o teclado", 10, || {
            relay.send(&InputCmd::ReleaseAll)
        });

        // Keys pressed here while the remote screen is in front.
        let input = InputHandle::spawn();
        let win = |k: &str| InputCmd::Combo(vec!["MetaLeft".into(), k.into()]);
        let run_dialog = || unsafe { FindWindowW(w!("#32770"), w!("Run")) }.is_ok();
        let seen = std::sync::Arc::new(std::sync::Mutex::new(String::new()));
        let out = seen.clone();
        let capture = keys::start(None, move |code, down| {
            let mut s = out.lock().unwrap();
            s.push_str(if down { "+" } else { "-" });
            s.push_str(code);
        })
        .unwrap();
        let policy = || {
            std::process::Command::new("reg")
                .args([
                    "query",
                    r"HKCU\Software\Microsoft\Windows\CurrentVersion\Policies\System",
                ])
                .args(["/v", "DisableLockWorkstation"])
                .output()
                .is_ok_and(|o| String::from_utf8_lossy(&o.stdout).contains("0x1"))
        };
        ok &= wait("Win+L deixa de bloquear quem está acessando", 5, policy);
        input.send(win("KeyR"));
        ok &= wait("Win+R vai para a tela remota", 5, || {
            *seen.lock().unwrap() == "+MetaLeft+KeyR-KeyR-MetaLeft"
        });
        std::thread::sleep(Duration::from_secs(2));
        ok &= wait("e não abre nada neste computador", 1, || !run_dialog());
        drop(capture);
        ok &= wait("Win+L volta ao normal ao sair da tela remota", 5, || {
            !policy()
        });
        input.send(win("KeyR"));
        ok &= wait("Win+R volta a valer aqui", 10, run_dialog);
        input.send(InputCmd::Combo(vec!["Escape".into()]));
        ok &= wait("Executar fechado", 5, || !run_dialog());

        // Time of use: the program in front, by its own name, and nothing while turned off.
        let usage = || {
            let r = service::call(ServiceMsg::Usage(None)).unwrap();
            r.usage.unwrap()
        };
        let today = || usage().days.pop().unwrap();
        ok &= wait("tempo de uso desligado de fábrica", 1, || {
            !usage().tracking && today().is_empty() && today().on.is_empty()
        });
        ok &= wait("os sites não ligam sem o tempo de uso", 1, || {
            service::call(ServiceMsg::TrackSites(true)).is_err() && !usage().sites
        });
        service::call(ServiceMsg::TrackUsage(true)).unwrap();
        input.send(win("KeyR"));
        wait("Executar aberto", 10, run_dialog);
        input.send(InputCmd::Text("notepad".into()));
        input.send(InputCmd::Combo(vec!["Enter".into()]));
        ok &= wait("registra o programa em uso", 70, || {
            let apps = today().apps;
            apps.iter().any(|a| a.exe == "notepad.exe" && a.secs >= 10)
        });
        let d = today();
        println!("  {d:?}");
        ok &= wait("com o nome do programa, a hora e o PC ligado", 1, || {
            let named = d.apps.iter().any(|a| a.name == "Notepad");
            named && d.hours.iter().sum::<u32>() == d.active && !d.on.is_empty()
        });
        let _ = std::process::Command::new("taskkill")
            .args(["/IM", "notepad.exe", "/F"])
            .output();

        // Sites: the main address and nothing else, in real browsers.
        let front = || {
            let mut b = [0u16; 256];
            let n = unsafe { GetWindowTextW(GetForegroundWindow(), &mut b) };
            String::from_utf16_lossy(&b[..n.max(0) as usize])
        };
        let open = |command: &str, secs: u64| {
            input.send(win("KeyR"));
            wait("Executar aberto", 10, run_dialog);
            input.send(InputCmd::Text(command.into()));
            input.send(InputCmd::Combo(vec!["Enter".into()]));
            std::thread::sleep(Duration::from_secs(secs));
            let title = front();
            println!("  {command} -> {title:?}");
            title
        };
        open("chrome --no-first-run https://www.example.com/antes", 12);
        ok &= wait("sites desligados de fábrica", 1, || {
            let r = usage();
            r.tracking && !r.sites && r.days.iter().all(|d| d.sites.is_empty())
        });
        service::call(ServiceMsg::TrackSites(true)).unwrap();
        open("chrome https://www.example.com/pagina?busca=segredo", 14);
        // Typed and left there, without going to it.
        input.send(InputCmd::Combo(vec!["ControlLeft".into(), "KeyT".into()]));
        std::thread::sleep(Duration::from_secs(1));
        input.send(InputCmd::Text("digitado.example.com".into()));
        std::thread::sleep(Duration::from_secs(7));
        input.send(InputCmd::Combo(vec!["Tab".into()]));
        std::thread::sleep(Duration::from_secs(7));
        open("chrome --incognito https://anonima-chrome.example.org", 13);
        open("msedge --no-first-run https://example.net/x", 18);
        open("msedge --inprivate https://anonima-edge.example.org", 13);
        // The welcome screen of a new Firefox covers the address bar.
        for v in ["/v SkipTermsOfUse", r"\UserMessaging /v SkipOnboarding"] {
            let command = format!(
                r"add HKLM\SOFTWARE\Policies\Mozilla\Firefox{}{v} /t REG_DWORD /d 1 /f",
                if v.starts_with('/') { " " } else { "" }
            );
            let _ = std::process::Command::new("reg")
                .args(command.split(' '))
                .status();
        }
        open("firefox https://example.org/x", 20);
        open(
            "firefox -private-window https://anonima-firefox.example.org",
            15,
        );
        let sites = || today().sites;
        for (browser, site) in [
            ("Chrome", "example.com"),
            ("Edge", "example.net"),
            ("Firefox", "example.org"),
        ] {
            ok &= wait(&format!("registra o site no {browser}"), 40, || {
                sites().iter().any(|s| s.site == site && s.secs >= 5)
            });
        }
        let d = today();
        println!("  {:?}\n  {:?}", d.sites, d.apps);
        ok &= wait("janela anônima fica de fora", 1, || {
            !d.sites.iter().any(|s| s.site.contains("anonima"))
        });
        ok &= wait("mas conta no tempo do navegador", 1, || {
            ["chrome.exe", "msedge.exe", "firefox.exe"].iter().all(|b| {
                let a = d.apps.iter().find(|a| a.exe == *b);
                a.is_some_and(|a| a.in_sites > 0 && a.secs >= a.in_sites + 5)
            })
        });
        ok &= wait("o que foi só digitado, também", 1, || {
            !d.sites.iter().any(|s| s.site.contains("digitado"))
        });
        let close = || {
            for b in ["chrome.exe", "msedge.exe", "firefox.exe"] {
                let _ = std::process::Command::new("taskkill")
                    .args(["/IM", b, "/F", "/T"])
                    .output();
            }
            std::thread::sleep(Duration::from_secs(1));
        };
        close();

        // Blocked sites. The company already had one of its own in the list of Chrome.
        let reg = |args: &[&str]| {
            let o = std::process::Command::new("reg").args(args).output();
            o.map(|o| String::from_utf8_lossy(&o.stdout).into_owned())
                .unwrap_or_default()
        };
        let chrome = r"HKLM\SOFTWARE\Policies\Google\Chrome\URLBlocklist";
        let company = "da-empresa.example.net";
        reg(&["add", chrome, "/v", "1", "/d", company, "/f"]);
        let change = |block: &[&str], allow: &[&str]| {
            let all = |l: &[&str]| l.iter().map(|s| s.to_string()).collect();
            service::call(ServiceMsg::BlockSites {
                block: all(block),
                allow: all(allow),
            })
            .map(|r| r.blocked)
        };
        ok &= wait("recusa bloquear um país inteiro", 1, || {
            change(&["com.br"], &[]).is_err() && change(&[], &[]).unwrap().is_empty()
        });
        ok &= wait("bloqueia um site", 1, || {
            change(&["https://www.example.com/x"], &[]).unwrap() == ["example.com"]
        });
        println!("{}", reg(&["query", chrome]));
        let page = "Example Domain";
        // Without it, a new Chrome or Edge shows its welcome screen instead of the page.
        for command in [
            "chrome --no-first-run",
            "chrome --no-first-run --incognito",
            "msedge --no-first-run",
            "msedge --no-first-run --inprivate",
            "firefox",
        ] {
            let title = open(&format!("{command} https://www.example.com"), 12);
            ok &= wait(&format!("{command}: site bloqueado não abre"), 1, || {
                // The page of the browser itself, saying that it is blocked.
                title.contains("www.example.com") || title.contains("Blocked Page")
            });
            let title = open(&format!("{command} https://example.org"), 12);
            ok &= wait(&format!("{command}: os outros abrem"), 1, || {
                title.contains(page)
            });
        }
        close();
        ok &= wait("libera o site", 1, || {
            change(&[], &["example.com"]).unwrap().is_empty()
        });
        for command in ["chrome --no-first-run", "msedge --no-first-run", "firefox"] {
            let title = open(&format!("{command} https://www.example.com"), 12);
            ok &= wait(&format!("{command}: site liberado abre"), 1, || {
                title.contains(page)
            });
        }
        close();
        ok &= wait("o bloqueio da empresa continua lá", 1, || {
            let left = reg(&["query", chrome]);
            left.contains(company) && !left.contains("REG_SZ    example.com")
        });
        // Stays for the update and the uninstaller (see prova.ps1).
        change(&["fica.example.com"], &[]).unwrap();

        // Ctrl+Alt+Del leads to a protected screen.
        let sas = ["ControlLeft", "AltLeft", "Delete"].map(String::from);
        input.send(InputCmd::Combo(sas.to_vec()));
        ok &= wait("Ctrl+Alt+Del abre a tela protegida", 10, locked);
        ok &= wait("imagem da tela protegida", 1, || shot("2-ctrl-alt-del.bmp"));
        input.send(InputCmd::Combo(vec!["Escape".into()]));
        ok &= wait(
            "o teclado funciona na tela protegida (Esc sai dela)",
            10,
            || !locked(),
        );

        input.send(win("KeyL"));
        ok &= wait("Win+L bloqueia o computador acessado", 10, locked);
        ok &= wait("imagem da tela de bloqueio", 1, || shot("3-bloqueio.bmp"));
        ok &= wait(
            "a tela de bloqueio abre o campo de senha e aceita texto",
            1,
            || {
                let picture = || std::fs::read("provas/3-bloqueio.bmp").unwrap_or_default();
                let mut before = picture();
                // Windows Server only leaves the lock screen with Ctrl+Alt+Del.
                let tries: [(&str, Vec<InputCmd>); 5] = [
                    ("nada", vec![]),
                    ("Enter", vec![InputCmd::Combo(vec!["Enter".into()])]),
                    ("espaço", vec![InputCmd::Combo(vec!["Space".into()])]),
                    ("Ctrl+Alt+Del", vec![InputCmd::Combo(sas.to_vec())]),
                    ("texto", vec![InputCmd::Text("abc".into())]),
                ];
                let (mut opened, mut typed) = (false, false);
                for (what, cmds) in tries {
                    cmds.into_iter().for_each(|c| input.send(c));
                    std::thread::sleep(Duration::from_millis(2500));
                    shot("3-bloqueio.bmp");
                    let now = picture();
                    let n = before.iter().zip(&now).filter(|(a, b)| a != b).count();
                    println!(
                        "  depois de {what}: {n} bytes mudaram; {:?}",
                        desktop::input_desktop()
                    );
                    match what {
                        "nada" => {}
                        "texto" => typed = opened && n > 0,
                        _ => opened |= n > 100_000,
                    }
                    before = now;
                }
                opened && typed
            },
        );

        ok &= wait("tela bloqueada conta como parado", 70, || {
            today().idle >= 10
        });
        let used = today();
        println!("  {used:?}");
        ok &= wait("desligar o registro mantém os dias guardados", 1, || {
            service::call(ServiceMsg::TrackUsage(false)).unwrap();
            !usage().tracking && !usage().sites && today().active >= used.active
        });

        let (_, record) = Comeback::issue("111222333");
        let asked = service::call(ServiceMsg::Restart(record.clone()));
        let undone = std::process::Command::new("shutdown").arg("/a").status();
        println!(
            "  reiniciar: {:?}; cancelar: {undone:?}",
            asked.as_ref().err()
        );
        ok &= wait("pede o reinício ao Windows", 1, || {
            asked.is_ok() && undone.as_ref().is_ok_and(|s| s.success())
        });
        let kept = || service::call(ServiceMsg::Comeback).unwrap().comeback;
        ok &= wait("guarda o bilhete de volta", 1, || {
            kept() == Some(record.clone())
        });
        service::call(ServiceMsg::ForgetComeback).unwrap();
        ok &= wait("esquece o bilhete", 1, || kept().is_none());
        std::process::exit(if ok { 0 } else { 1 });
    }
}
