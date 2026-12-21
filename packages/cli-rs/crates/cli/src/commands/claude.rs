//! `claude accounts` and `claude import`: the TypeScript CLI installs, lists and removes the per-account servers, and
//! imports terminal Claude Code sessions into them.

use opencode_service::delegate;
use opencode_util::error;

use super::Context;
use crate::args::{ClaudeArgs, ClaudeCommand};

pub fn run(_context: &Context, args: &ClaudeArgs) -> error::Result<()> {
    match &args.command {
        None => crate::help::print(&["claude"]),
        Some(ClaudeCommand::Accounts(None)) => crate::help::print(&["claude", "accounts"]),
        Some(ClaudeCommand::Accounts(Some(_)) | ClaudeCommand::Import) => {
            // The TypeScript binary replaces this process, so this process's queued records go first.
            crate::telemetry::flush();
            Err(delegate::forward().into())
        }
    }
}
