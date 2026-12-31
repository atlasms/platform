# Playout Export — MCRList (Cinegy Air) Format

> The concrete playlist format Atlas produces at **send-to-air** for third-party playout.
> This documents the **Cinegy Air `mcrs_playlist`** ("MCRList") XML, based on a real channel's
> playlist (281 items, UHD 50p) and on [Cinegy's published format](https://open.cinegy.com/misc/xml-playlist-format).
> [§5.1](#51-what-is-proven-documented-and-refused) says which of the two each rule rests on.
> Parent: [Integration Guide](10-third-party-developer-guide.md). Decision:
> [D1 — integrate with external playout](../01-technical-brief.md#9-resolved-decisions).
> Requirement: [FR-SCH-5](../requirements/05-functional-requirements.md#scheduling).

Atlas does **not** drive playout hardware ([D1](../01-technical-brief.md#9-resolved-decisions)).
Instead, [Scheduling](../architecture/03-service-catalog.md#scheduling) exports the approved
program as a standard playlist and [HSM](../architecture/03-service-catalog.md#hsm--hierarchical-storage-manager)
copies the referenced hi-res media to a control-room network destination. The first
supported format is **Cinegy Air MCRList**; the exporter is **pluggable** so other playout
systems' formats can be added.

## 1. What MCRList is

MCRList is an **XML** document (the sample carries a `.txt` extension only for transport; it
is XML). Its root element is `<mcrs_playlist>` and it begins with a Cinegy marker comment:

```xml
<?xml version="1.0"?>
<!--cinegy air control playlist-->
<mcrs_playlist>
  …
</mcrs_playlist>
```

## 2. Document structure

The hierarchy is **playlist → program → block → item**, where each item is a clip on the
timeline that references a media file (an MXF) by path.

```mermaid
flowchart TD
    PL["mcrs_playlist<br/>guid, version, TV_Format"] --> PR["program (name)<br/>guid, detailKey"]
    PR --> BL["block (name)<br/>guid"]
    BL --> IT["item (name, in/out, type, flags, start)<br/>guid, FrameRate, Aspect"]
    IT --> TL["timeline (duration, version)"]
    TL --> GV["group type=video<br/>width/height/aspect/framerate"]
    TL --> GA["group type=audio<br/>channels (one group per channel)"]
    TL --> GN["group type=vanc<br/>ancillary data"]
    GV --> TR["track → clip (srcref, start/stop/mstart/mstop)"]
    TR --> Q["quality src=&quot;\\path\\file.MXF&quot; id"]
    IT --> SP["src_path, src_modified"]
    IT --> AM["AudioMatrix (channel mapping)"]
    IT --> AA["ActiveAspect"]
```

## 3. Elements & attributes

### `mcrs_playlist` (root)
| Child | Meaning | Sample |
|-------|---------|--------|
| `guid` | Unique playlist id (GUID in braces) | `{0DB3F9CF-…}` |
| `version` | Playlist schema version | `3` |
| `TV_Format` | Channel raster + aspect + rate | `3840x2160 16:9 50p` |
| `program` | One or more program containers | see below |

### `program`
| Attribute / child | Meaning | Sample |
|-------------------|---------|--------|
| `name` (attr) | Program name | `New Program` |
| `guid` | Program id | `{23CB4B4A-…}` |
| `detailKey` | Cinegy internal key | `_7759c17a` |
| `block` | One or more blocks | see below |

### `block`
| Attribute / child | Meaning | Sample |
|-------------------|---------|--------|
| `name` (attr) | Block name | `New Block` |
| `guid` | Block id | `{D30EEF8F-…}` |
| `item` | Ordered playout items | see below |

### `item` (a clip on air)
| Attribute | Meaning | Sample |
|-----------|---------|--------|
| `name` | Display title of the clip | `23- …` |
| `src_in` / `src_out` | Source in/out **timecode** `HH:MM:SS:FF` | `00:00:00:00` / `00:03:17:13` |
| `in` / `out` | Playout in/out timecode (often = source) | `00:00:00:00` / `00:03:17:13` |
| `type` | `clip`, `live` or `comment` (Cinegy) | `clip` |
| `flags` | Bit flags (hex or int). `0x10` is a **clocked** item: it starts at its `start`. Also defined by Cinegy: `0x20` manual end, `0x40` join in progress, `0x80`/`0x100` loop body/first, `0x20000` no downmix | `0x10`, `0` |
| `start` (optional) | A clocked item's wall-clock start, UTC. Absent on every other item | `20:40:58.840Z` |

| Child | Meaning | Sample |
|-------|---------|--------|
| `guid` | Item id | `{3A986438-…}` |
| `FrameRate` | Frames/sec | `50` |
| `Aspect` | Display aspect | `16:9` |
| `timeline` | Media timeline (below) | — |
| `src_path` | Absolute path to the media file | `D:\…\clip.MXF` |
| `src_modified` | Source file mtime, UTC. Cinegy writes the milliseconds as a **bare number**: its `.37Z` is 37 ms, where ISO-8601 reads 370 | `2022-03-20T06:07:22.155Z` |
| `AudioMatrix` | Channel mapping matrix | see below |
| `ActiveAspect` | Active picture aspect | `16:9` |

### `timeline`
`duration` and clip `start/stop/mstart/mstop` are in **seconds** (float); item `in/out` are
in **timecode**. Contains one `<group>` per essence kind:

| `group type` | Attributes | Notes |
|--------------|-----------|-------|
| `video` | `width height aspect framerate progressive` | Single video track. |
| `audio` | `channels` | **One group per audio track of the file**, `channels` being how many that track carries. A file of mono tracks appears as several 1-channel groups; a stereo track is one 2-channel group. |
| `vanc` | `width height framerate startline` | Vertical ancillary data (captions/metadata). Only for a file that has it. |

Each group contains `<track><clip srcref="…" start stop mstart mstop><quality src="…" id="…"/></clip></track>`.
`srcref` numbers the timeline's clips from 0, one per group; every group of an item names the same
file. `quality src` is the file path, with `track="N"` for the file's audio track N, counted from 0
and **left out for track 0**.

### `AudioMatrix`
| Attribute | Meaning | Sample |
|-----------|---------|--------|
| `name` | Preset name | `Default 8` |
| `description` | Human description | `Default mapping, 8 channels, direct` |
| `value` | Rows `;`-separated, columns `,`-separated (out×in gain matrix) | `1,0,0,…;0,1,0,…;…` |
| `default` | Is the default mapping | `True` |

## 4. How Atlas populates it

| MCRList field | Atlas source |
|---------------|--------------|
| `TV_Format` | Channel delivery spec (raster/aspect/rate) from channel config |
| `program` / `block` names | The schedule's broadcast date: a reel is one program of one block |
| `item name` | Asset title from [MAM](../architecture/03-service-catalog.md#mam--mediametadata--asset-management), as the schedule item carries or overrides it |
| `src_in/out`, `duration` | The **whole file**, by its measured duration |
| `in/out` | The part that plays: the item's `mediaIn`/`mediaOut`, else the whole file |
| `FrameRate`, `Aspect`, group rasters, audio groups | Broadcast rendition's technical metadata, as MTS measured it on the file it wrote |
| `src_path` | **Control-room network path** where HSM copied the hi-res file |
| `src_modified` | Rendition file mtime |
| `guid` (all levels) | Newly minted, stored on the schedule for round-tripping |
| `AudioMatrix` | Channel-mapping profile from channel config |
| `start`, `flags` | The scheduled air time and `0x10`, on clocked items only: the first, every `fixed` anchor, and an item that follows dead air |
| `detailKey` | `_` and the first eight digits of the program's GUID |

**Critical coupling:** `src_path` must be valid **from the playout server's perspective**, so
HSM's send-to-air copy target and the paths written into the MCRList must agree. This mapping
is per-channel configuration (a "control-room destination" + path-rewrite rule).

## 5. Generation rules & validation

- **Path rewriting:** Atlas stores assets by its own tiering; the exporter rewrites each
  rendition's location to the **control-room path** the playout expects (UNC or mapped
  drive). Validate that every `src_path` resolves on the playout host. HSM does the rewrite with the
  same rule that places the copy ([hsm.md §13e](../architecture/services/hsm.md)), and checks every
  copy at the destination before the playlist is published (§13g). Whether the playout host sees the
  share under the profile's path, only a test day in the playout shows.
- **Timecode vs seconds:** emit `in/out/src_in/src_out` as `HH:MM:SS:FF`, where **FF counts 25 to the
  second in a 50p channel too** (one count is two pictures); emit `duration`/clip `start/stop` as
  seconds. Keep them consistent: count whole frames once, rounding the file's length **down**, and
  write both from the count.
- **Audio layout:** emit one `audio` group per audio track the file has, and the channel's
  `AudioMatrix`: input channel *n* to output *n*. The matrix is as wide as the playout's outputs,
  whatever the file holds.
- **The clock:** an item without `0x10` starts when the one before it ends. So a gap in the reel would
  close up and air the rest of the day early, unless the item after it is clocked. A gap within one
  second is not dead air: the editor keeps lengths in whole seconds.
- **The slot:** an item may not play more than one second longer than its slot. It would push the
  day back, past the times its approval and rights were judged for.
- **Only approved media:** items must reference **approved** renditions
  ([FR-SCH-3](../requirements/05-functional-requirements.md#scheduling)); the exporter fails
  closed if a referenced rendition is missing or unapproved.
- **Round-trip:** persist the generated GUIDs on the schedule so re-exports are stable and
  as-run reconciliation is possible.

### 5.1 What is proven, documented and refused

| Rule | Rests on |
|------|----------|
| The structure, order and attributes of a playlist of whole clips; 50p; 25 counts to the second; one group per audio track, mono or stereo; no `vanc` group on a file without VANC; `start` as a time of day | **Proven:** the real playlist's 281 items, rebuilt byte for byte once four things are set aside: its VANC groups, a stray line break, Cinegy's own names and key, and how a title's spaces and the milliseconds are written |
| A part of a file: `in`/`out` inside `src_in`/`src_out`, the timeline still the whole file | **Documented by Cinegy**, not in the sample. Load one in Cinegy before relying on it |
| A clocked item after the first (`0x10` with `start`) | **Documented by Cinegy**, not in the sample. Same |
| 25i and 25p files (`framerate="25"`, `progressive="n"` or `"y"`) | **Documented by Cinegy**, not in the sample. Same |
| UNC paths (`\\host\share\…`) | Not in the sample, whose paths are on a drive. Same |
| A **live** item | **Refused.** Cinegy names the type and does not say what one contains |
| Any other frame rate (23.976, 24, 29.97, 30, 59.94, 60) | **Refused.** How `FF` counts at them is not shown |
| A file whose picture or sound was never measured (made before EP-31.6) | **Refused.** Transcode it again |

`start` names no date, as in the sample. A list loaded more than a day before it airs would be
ambiguous; Cinegy's own page shows a dated form, which may be the better choice for such a channel.

**The evidence stays private.** The repository is public and a playlist names a channel's
programmes, paths and hosts. The committed fixture has the real structure with every value made up;
the same test runs on a real file named in `ATLAS_MCRLIST_SAMPLE`.

## 6. Pluggable exporters

MCRList (Cinegy) is the first exporter. The Scheduling service exposes a **format-plugin
interface** so other playout targets can be added without touching scheduling logic:

| Target | Format | Status |
|--------|--------|--------|
| Cinegy Air / Playout | `mcrs_playlist` (this doc) | ✅ Serializer built (EP-31.6) |
| Generic | CSV / simple XML | Candidate |
| Others | vendor-specific | On request |

> If the launch customer's playout is **not** Cinegy, confirm its exact schema early — the
> exporter interface stays the same, only the serializer changes.

---
_Back to the [Integration Guide](10-third-party-developer-guide.md)._
