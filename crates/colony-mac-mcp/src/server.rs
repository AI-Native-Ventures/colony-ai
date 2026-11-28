//! The stdio MCP server the agent talks to: four tools that run on the owner's
//! Mac. The schemas mirror `buzz-dev-mcp` so the model uses them the same way,
//! plus one optional `need` line the proxy keeps in the cloud.

use std::sync::Arc;

use rmcp::model::{
    CallToolRequestParams, CallToolResult, ListToolsResult, PaginatedRequestParams,
    ServerCapabilities, ServerInfo, Tool,
};
use rmcp::service::RequestContext;
use rmcp::{ErrorData, RoleServer, ServerHandler};
use serde_json::{json, Map, Value};

use crate::proxy::Proxy;
use crate::transport::Transport;

const NEED_DESCRIPTION: &str = "One short line, in plain words: what you need from the Mac for this call (for example: your Downloads folder). It is only used to tell the owner if the Mac is off.";

fn object(value: Value) -> Arc<Map<String, Value>> {
    match value {
        Value::Object(map) => Arc::new(map),
        _ => Arc::new(Map::new()),
    }
}

/// The tool list, for a Mac called `mac_name`.
pub fn tools(mac_name: &str) -> Vec<Tool> {
    let on = format!("on {mac_name}, the owner's Mac (not the cloud computer)");
    vec![
        Tool::new(
            "shell",
            format!(
                "Run a shell command {on}, under the owner's account. timeout_ms defaults to 120000 and is capped at 1200000. Output is tail-truncated. Use this for the owner's own files and programs."
            ),
            object(json!({
                "type": "object",
                "properties": {
                    "command": {"type": "string"},
                    "workdir": {"type": "string"},
                    "timeout_ms": {"type": "integer", "minimum": 0},
                    "need": {"type": "string", "description": NEED_DESCRIPTION}
                },
                "required": ["command"]
            })),
        ),
        Tool::new(
            "read_file",
            format!("Read a text file {on}. Returns lines as `{{number}}:{{content}}`. Use `offset` (0-based) and `limit` (default 2000) to window into a large file."),
            object(json!({
                "type": "object",
                "properties": {
                    "path": {"type": "string"},
                    "offset": {"type": "integer", "minimum": 0},
                    "limit": {"type": "integer", "minimum": 0},
                    "workdir": {"type": "string"},
                    "need": {"type": "string", "description": NEED_DESCRIPTION}
                },
                "required": ["path"]
            })),
        ),
        Tool::new(
            "str_replace",
            format!("Atomic find-and-replace in a file {on}. old_str must occur exactly once unless replace_all is true. Returns a unified diff."),
            object(json!({
                "type": "object",
                "properties": {
                    "path": {"type": "string"},
                    "old_str": {"type": "string"},
                    "new_str": {"type": "string"},
                    "replace_all": {"type": "boolean"},
                    "workdir": {"type": "string"},
                    "need": {"type": "string", "description": NEED_DESCRIPTION}
                },
                "required": ["path", "old_str", "new_str"]
            })),
        ),
        Tool::new(
            "view_image",
            format!("Look at an image file {on}. Returns an image the model can see, resized to a longest edge of 1568px by default (`max_dim`, 64 to 2048)."),
            object(json!({
                "type": "object",
                "properties": {
                    "source": {"type": "string"},
                    "max_dim": {"type": "integer", "minimum": 64, "maximum": 2048},
                    "workdir": {"type": "string"},
                    "need": {"type": "string", "description": NEED_DESCRIPTION}
                },
                "required": ["source"]
            })),
        ),
    ]
}

/// What the agent is told about these tools, for a Mac called `mac_name`.
pub fn instructions(mac_name: &str) -> String {
    format!(
        "These tools run on {mac_name}, your owner's Mac, not on your cloud computer. They work only while that Mac is on and Colony is open on it, and only in turns your owner started. If a call answers mac_offline, stop using the Mac for this turn."
    )
}

/// The MCP server around a [`Proxy`].
pub struct MacServer<T: Transport + 'static> {
    proxy: Arc<Proxy<T>>,
}

impl<T: Transport + 'static> MacServer<T> {
    /// A server for `proxy`.
    pub fn new(proxy: Proxy<T>) -> Self {
        Self {
            proxy: Arc::new(proxy),
        }
    }
}

impl<T: Transport + 'static> ServerHandler for MacServer<T> {
    fn get_info(&self) -> ServerInfo {
        ServerInfo::new(ServerCapabilities::builder().enable_tools().build())
            .with_server_info(rmcp::model::Implementation::new(
                "colony-mac-mcp",
                env!("CARGO_PKG_VERSION"),
            ))
            .with_instructions(instructions(self.proxy.device_name()))
    }

    async fn list_tools(
        &self,
        _request: Option<PaginatedRequestParams>,
        _context: RequestContext<RoleServer>,
    ) -> Result<ListToolsResult, ErrorData> {
        Ok(ListToolsResult {
            tools: tools(self.proxy.device_name()),
            ..Default::default()
        })
    }

    async fn call_tool(
        &self,
        request: CallToolRequestParams,
        _context: RequestContext<RoleServer>,
    ) -> Result<CallToolResult, ErrorData> {
        Ok(self
            .proxy
            .call(request.name.as_ref(), request.arguments.unwrap_or_default())
            .await)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_four_tools_are_listed_with_a_need_line_and_the_mac_name() {
        let listed = tools("Basheer's MacBook");
        let names: Vec<_> = listed.iter().map(|t| t.name.to_string()).collect();
        assert_eq!(names, crate::frame::TOOLS);
        for tool in &listed {
            assert!(
                tool.input_schema["properties"]["need"].is_object(),
                "{} has no need line",
                tool.name
            );
            assert!(tool
                .description
                .as_deref()
                .unwrap_or_default()
                .contains("Basheer's MacBook"));
        }
    }

    #[test]
    fn nothing_the_model_reads_names_the_old_product() {
        let mut text = serde_json::to_string(&tools("Basheer's MacBook")).unwrap();
        text.push_str(&instructions("Basheer's MacBook"));
        assert!(
            !text.to_ascii_lowercase().contains("buzz"),
            "the old name leaked into agent-visible text: {text}"
        );
    }
}
