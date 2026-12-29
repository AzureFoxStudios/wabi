# Lift import check

This original moving platform and its generated red and blue checker use no external art or models. Intended license is the repository license (see LICENSE). The fixture checks the downstream path independently of model generation. Run from the repository root on Linux with Blender 4.3.2 on PATH, GNU timeout and Redot 26.3 stable Linux x64 (85e520394).

```bash
REDOT=/absolute/path/to/redot bash scripts/redot-asset/check.sh
```

The script starts Blender with factory settings in a disposable home, generates a GLB, imports it through Redot's headless editor and samples the imported animation. An optional output argument keeps a fresh GLB at a new path. Use the bundled Lift.glb for browser comparison. The tested export uses glTF 2.0, Khronos Blender I/O 4.3.47, an embedded PNG and no Draco compression.

## Recorded Linux check, 2026-12-30 Thailand

- Lift.glb is 3,096 bytes. SHA-256 is `dee6f2efc5fe222dcc23eaa0db583862811f0a269741a31d229bcdb01081a793`.
- LIFT_IMPORT_OK. Twelve triangles. Redot XYZ size 2 × 0.5 × 1 metres. Signal material, 2 × 2 albedo, metallic 0.25 and roughness 0.625.
- Rise runs one second. At 0.5 and 1 second the vertical displacements are 0.5 and 1 metre. Use linear keys at frames 0 and 24 with 24 fps. An initial frame 1–25 trial imported as 1.0417 seconds.
- Blender warned about unavailable optional Draco. Redot reported renderer and ObjectDB leaks at editor shutdown. The numerical checks passed. Headless checks cannot establish perceived shading or texture orientation.

## Competition hardware handoff still required

1. Choose original reference images of a prop and a jointed character. Record author, permissions, intended license, file hashes, hardware, driver, tool revisions, asset budgets and the person reviewing each asset.
2. In the approved ComfyUI environment use the [TRELLIS.2 workflow referenced by the card](https://blog.comfy.org/p/trellis2-and-pixal3d-are-now-native). Save the workflow JSON, exact model revisions and checksums, seed, resolution, settings, elapsed time, peak VRAM and original mesh and PBR outputs. Do not assume a normal map proves the geometry is correct.
3. In Blender inspect topology, UV seams, normals and material inputs. Compare baked normal and AO detail with the high-poly geometry. Save a separate simplified copy, record triangle and texture budgets, set units and pivot, and check rig weights and clips on the character. Export an embedded GLB. Reimport it and inspect frames at start, midpoint and end. Archive the source and export checksums.
4. In a trusted disposable Redot project import that GLB. Compare bounds, axes, materials, texture orientation, skinning and clip timings against Blender. Record screenshots and timing. The automated Lift assertions are specific to Lift.
5. With approval, share the same hashed bytes in a scoped Wabi test room. Have a second authorized user confirm the downloaded hash and compare browser preview with the same camera, lighting and animation samples. Test the small Lift fixture first. Record missing clip controls or mismatches on the asset card. Preserve source, import sidecars and logs separately from private caches and export credentials.

No ComfyUI generation, rig validation, competition hardware profiling, live Wabi transfer or browser preview was performed by this script.
