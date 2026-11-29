---
name: match-reference-look
description: Grade a clip in DaVinci Resolve so it matches the look of a reference image (a screenshot, film still or photo), as a LUT on a color node. Use when asked to "match this clip to this image", "make it look like this", "copy this grade/look", or to give a whole timeline one reference look.
license: See the LICENSE file of resolve-mcp-kit
compatibility: opencode, Claude Code, Odysseus. Requires the resolve MCP server from resolve-mcp-kit (write tools on) next to an open DaVinci Resolve with a project loaded, or a site-video queue on that computer.
metadata:
  server: resolve-mcp-kit
---

# Match a reference look

`match_reference` (MCP) or `match_clip_to_image` (Odysseus chat) copies an image's color balance, contrast,
saturation and tone onto clips in Resolve. It writes a 33 point .cube LUT and puts it on one color node per clip.

## Ground rules

- Resolve must be open with the user's project loaded. Check `resolve_status` first. If it is not connected, or the
  only project is an unsaved "Untitled Project", say so and stop: never create, open or save projects for this.
- It never overwrites a grade. It uses a node labelled `RefMatch`, else a node holding an earlier RefMatch LUT, else
  the last node if it is empty. If a clip comes back in `skipped` with "Alt+S", tell the user: on the Color page,
  select the last node, press Alt+S to add a serial node (label it RefMatch if they like), then ask again.
- `ref_path` is a path on the Resolve computer. In Odysseus the image attached in the chat is used automatically;
  pass `image` only for a link or to pick an older attachment by file name.
- Do not save the project for the user unless they ask. The grade is live in the open project.

## Choosing the arguments

| The user says | Arguments |
|---|---|
| "match this clip to this image" | defaults: scope `clip`, strength 0.8 |
| "subtle", "a hint of" | strength 0.4 to 0.5 |
| "exactly", "all the way" | strength 1.0 |
| "the whole timeline", "every clip" | scope `timeline` (each clip is matched on its middle frame) |
| "everything on V2" | scope `track`, track 2 |
| "use node 3" / "the node called Look" | node `3` / node `Look` |

With scope `clip`, the frame under the playhead is the one matched, so ask the user to park the playhead on a
representative frame of the shot if it matters.

## After it runs

Report per clip: the node used, and whether it replaced an earlier match. Give the before | after | reference preview
(the `preview` path, or in Odysseus the preview link in the tool output). Mention anything in `skipped` with its
reason. To try another strength, run it again: it replaces its own LUT on the same node.

## Things that commonly go wrong

- "no video clip under the playhead": the playhead is in a gap; move it onto the clip.
- "Resolve did not export the current frame": switch Resolve to the Color page and try again.
- "Resolve refused SetLUT": the LUT folder is not one Resolve scans. Set `RESOLVE_LUT_DIR` to Resolve's LUT folder
  (or add the folder to Resolve's LUT locations) and restart the server.
- 409 "a site video is being edited": the queue is using Resolve for a video; try again when it is done.
