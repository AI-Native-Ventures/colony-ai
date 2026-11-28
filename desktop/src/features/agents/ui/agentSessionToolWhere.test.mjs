import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { toolStepWhere } from "./agentSessionToolCatalog.ts";
import { getActivityHeadline } from "./agentSessionTranscriptPresentation.ts";
import { plainActivityLabel } from "./agentActivityPlainLabel.ts";

const MAC = "Lerato's MacBook Pro";
const item = (toolName, extra = {}) => ({
  id: "t1",
  type: "tool",
  renderClass: "shell",
  descriptor: null,
  title: toolName,
  toolName,
  buzzToolName: null,
  status: "completed",
  args: {},
  result: "",
  isError: false,
  timestamp: "2026-11-28T18:00:00Z",
  startedAt: "2026-11-28T18:00:00Z",
  completedAt: "2026-11-28T18:00:01Z",
  ...extra,
});

describe("tool step location", () => {
  it("mac_tool_step_reads_on_mac_name: a mac__ tool reads on the Mac's name", () => {
    assert.equal(
      toolStepWhere(item("mac__shell"), { cloud: true, macName: MAC }),
      `on ${MAC}`,
    );
    assert.equal(
      toolStepWhere(item("mac__read_file"), { cloud: true, macName: MAC }),
      `on ${MAC}`,
    );
  });

  it("any other tool of a cloud agent reads in the cloud", () => {
    assert.equal(
      toolStepWhere(item("shell"), { cloud: true, macName: MAC }),
      "in the cloud",
    );
    assert.equal(
      toolStepWhere(item("dev__shell"), { cloud: true, macName: MAC }),
      "in the cloud",
    );
    // A tool whose name only contains "mac" is not the Mac's.
    assert.equal(
      toolStepWhere(item("machine_learning__run"), {
        cloud: true,
        macName: MAC,
      }),
      "in the cloud",
    );
  });

  it("an agent on the Mac gets no location", () => {
    assert.equal(
      toolStepWhere(item("shell"), { cloud: false, macName: MAC }),
      null,
    );
    assert.equal(
      toolStepWhere(item("mac__shell"), { cloud: false, macName: MAC }),
      null,
    );
  });

  it("falls back to your Mac when the name is not known", () => {
    assert.equal(
      toolStepWhere(item("mac__shell"), { cloud: true, macName: null }),
      "on your Mac",
    );
  });

  it("the headline carries the location after the plain label", () => {
    assert.equal(
      getActivityHeadline(item("mac__shell"), { cloud: true, macName: MAC }),
      `Running a command on ${MAC}`,
    );
    assert.equal(
      getActivityHeadline(item("shell"), { cloud: true, macName: MAC }),
      "Running a command in the cloud",
    );
    assert.equal(getActivityHeadline(item("shell")), "Running a command");
  });

  it("a mac__ tool gets the same plain label as the cloud tool of that name", () => {
    assert.equal(
      plainActivityLabel(item("mac__read_file")).label,
      "Reading a file",
    );
    assert.equal(
      plainActivityLabel(item("mac__str_replace")).label,
      "Writing a file",
    );
    assert.equal(
      plainActivityLabel(item("mac__shell")).label,
      "Running a command",
    );
  });
});
