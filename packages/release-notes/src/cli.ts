#!/usr/bin/env bun
import { validateRevisions } from "./validation";

const [, , command, base, head, exemption] = process.argv;
if (command !== "validate" || !base || !head)
  throw Error("validate BASE HEAD [--skip]");

const release = validateRevisions(base, head, exemption === "--skip");
// The release workflow parses stdout, so print nothing else there.
if (release) console.log(JSON.stringify(release, null, 2));
