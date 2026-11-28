use super::*;

#[test]
fn descendants_finds_every_level_and_nothing_else() {
    // 1 -> 2 -> 4 -> 5, 1 -> 3, and an unrelated 9 -> 10.
    let table = [(2, 1), (3, 1), (4, 2), (5, 4), (9, 8), (10, 9), (1, 0)];
    let mut found = descendants(&table, 1);
    found.sort_unstable();
    assert_eq!(found, vec![2, 3, 4, 5]);
    assert!(descendants(&table, 5).is_empty());
}

#[test]
fn descendants_survives_a_cycle() {
    let table = [(2, 1), (1, 2)];
    let found = descendants(&table, 1);
    assert_eq!(found, vec![2]);
}

#[test]
fn the_process_table_is_read_from_ps_output() {
    let table = parse_process_table("  1     0\n 42     1\nbad line\n 77    42\n");
    assert_eq!(table, vec![(1, 0), (42, 1), (77, 42)]);
}

#[cfg(unix)]
mod real_processes {
    use super::*;

    /// A stand-in for `buzz-dev-mcp`: answers `initialize`, answers a
    /// `tools/call` at once when `MODE=echo`, and otherwise starts a sleeper
    /// in its OWN process group (as the real shell tool does) and waits.
    const FAKE_SERVER: &str = r#"#!/bin/sh
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":"2024-11-05","capabilities":{},"serverInfo":{"name":"fake","version":"0"}}}\n' "$id" ;;
    *'"method":"tools/call"'*)
      if [ "$MODE" = echo ]; then
        printf '{"jsonrpc":"2.0","id":%s,"result":{"content":[{"type":"text","text":"hi"}]}}\n' "$id"
      else
        perl -e 'setpgrp(0,0); exec "sleep","300"' &
        echo $! > "$PIDFILE"
        wait
      fi ;;
  esac
done
"#;

    struct Fixture {
        dir: std::path::PathBuf,
        executor: Arc<DevMcpExecutor>,
        pidfile: std::path::PathBuf,
    }

    impl Fixture {
        fn new(tag: &str, mode: &str) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "colony-mac-executor-{}-{}",
                std::process::id(),
                tag
            ));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            let script = dir.join("server.sh");
            std::fs::write(&script, FAKE_SERVER).unwrap();
            let pidfile = dir.join("sleeper.pid");
            let plan = SpawnPlan {
                program: "/bin/sh".into(),
                args: vec![script.display().to_string()],
                envs: vec![
                    ("MODE".into(), mode.into()),
                    ("PIDFILE".into(), pidfile.display().to_string()),
                ],
                cwd: Some(dir.clone()),
            };
            let executor = Arc::new(DevMcpExecutor::new(move |_agent: String| {
                let plan = plan.clone();
                Box::pin(async move { Ok(plan) })
            }));
            Self {
                dir,
                executor,
                pidfile,
            }
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    /// Alive means present and not a zombie (a container without an init
    /// process keeps killed children as zombies).
    fn alive(pid: u32) -> bool {
        let output = std::process::Command::new("ps")
            .args(["-o", "stat=", "-p", &pid.to_string()])
            .output()
            .unwrap();
        let state = String::from_utf8_lossy(&output.stdout);
        let state = state.trim();
        !state.is_empty() && !state.starts_with('Z')
    }

    async fn wait_for<T>(mut probe: impl FnMut() -> Option<T>) -> T {
        for _ in 0..500 {
            if let Some(value) = probe() {
                return value;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!("timed out waiting");
    }

    #[tokio::test]
    async fn a_call_returns_the_tool_result() {
        let fixture = Fixture::new("echo", "echo");
        let result = fixture
            .executor
            .call(
                "agent-1",
                "shell",
                json!({ "command": "ls" }),
                CancellationToken::new(),
            )
            .await
            .unwrap();
        assert_eq!(result["content"][0]["text"], "hi");
        // The server is kept: a second call reuses it.
        let again = fixture
            .executor
            .call("agent-1", "shell", json!({}), CancellationToken::new())
            .await
            .unwrap();
        assert_eq!(again["content"][0]["text"], "hi");
        fixture.executor.end_agent("agent-1").await;
    }

    #[tokio::test]
    async fn stop_kills_the_whole_process_tree() {
        let fixture = Fixture::new("tree", "hang");
        let cancel = CancellationToken::new();
        let executor = Arc::clone(&fixture.executor);
        let call = {
            let executor = Arc::clone(&executor);
            let cancel = cancel.clone();
            tokio::spawn(async move {
                executor
                    .call(
                        "agent-1",
                        "shell",
                        json!({ "command": "sleep 300" }),
                        cancel,
                    )
                    .await
            })
        };

        // The command is running, in a process group of its own.
        let pidfile = fixture.pidfile.clone();
        let sleeper: u32 = wait_for(|| {
            std::fs::read_to_string(&pidfile)
                .ok()
                .and_then(|text| text.trim().parse().ok())
        })
        .await;
        assert!(alive(sleeper), "the command should be running");

        cancel.cancel();
        let outcome = call.await.unwrap();
        assert_eq!(outcome, Err(ExecError::Stopped));

        wait_for(|| (!alive(sleeper)).then_some(())).await;
    }

    #[tokio::test]
    async fn ending_an_agent_kills_what_it_started() {
        let fixture = Fixture::new("end", "hang");
        let cancel = CancellationToken::new();
        let executor = Arc::clone(&fixture.executor);
        let call = {
            let executor = Arc::clone(&executor);
            let cancel = cancel.clone();
            tokio::spawn(async move {
                executor
                    .call(
                        "agent-1",
                        "shell",
                        json!({ "command": "sleep 300" }),
                        cancel,
                    )
                    .await
            })
        };
        let pidfile = fixture.pidfile.clone();
        let sleeper: u32 = wait_for(|| {
            std::fs::read_to_string(&pidfile)
                .ok()
                .and_then(|text| text.trim().parse().ok())
        })
        .await;

        // Lending ends while the command runs: Stop cancels first, then ends.
        cancel.cancel();
        let _ = call.await.unwrap();
        executor.end_agent("agent-1").await;
        wait_for(|| (!alive(sleeper)).then_some(())).await;
    }
}
