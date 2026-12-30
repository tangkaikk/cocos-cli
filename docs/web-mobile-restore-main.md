# Web Mobile restoration on main

Base: upstream/main `61e87416`. Source: `f90d74fb` on
`fix/restore-web-openpaas-on-editor-beta3`. The old
`fix/restore-web-openpaas-20261202` branch was reset to beta.3 and no longer
contains the restoration commit.

This migration restores only Web Mobile's OpenPaaS configuration, translations,
Bridge script injection, upload hooks, public option types, and view sources.
Web Desktop is unchanged. Existing main defaults, engine templates, built-in
server support, preview results, and platform discovery remain in place.

## Current PinK integration

The platform retains `contributes.builder` for standalone CLI and
`pinkBuildPlatforms` for PinK. The latter loads named editor hooks from the
bundled host module. The schema form accepts the game ID and business version.
`preBuildHook` resolves that game's legacy package context and the Bridge link;
`preStageHook` refreshes credentials for configured artifacts without replacing
the saved code version or Bridge token. Unconfigured preview stages do not log in.

The installed PinK host rejects custom build view RPC (`kind: view`). Therefore
the restored legacy game selector/preview view is retained as source but is not
registered as an active view. Restoring that UI requires corresponding PinK host
support. `activate()` remains available for the old view protocol; current PinK
uses the named editor hooks. A configured artifact may refresh credentials for
any stage because the current editor hook context does not expose the stage name.

Standalone CLI callers must supply the game ID, code version, Bridge URL and
upload credentials themselves. As in the source restoration, template generation
requires a Bridge URL. Upload uses the existing `web-common` implementation;
this migration does not implement the new six-endpoint Web package V2 protocol.
The legacy `publish` helper is not a completed production release API.

Main already loads saved build options for stages requiring them and merges
runtime package overrides. No older builder-index patch is applied.

## Validation

```sh
node node_modules/typescript/bin/tsc --noEmit --incremental false
node node_modules/typescript/bin/tsc -p src/core/builder/platforms/web-mobile/tsconfig.view.json
node src/core/builder/platforms/web-mobile/scripts/build-view.js
node --test workflow/test/web-mobile-restore.test.cjs
node node_modules/jest/bin/jest.js --runInBand --runTestsByPath src/core/builder/test/create-build-stage-task.spec.ts src/core/builder/test/execute-build-stage-task.spec.ts src/core/builder/test/query-platform-build-schema.spec.ts
```

Live OpenPaaS upload and authenticated PinK UI acceptance require a test game and
service environment; local checks do not exercise remote APIs.

Validated: root TypeScript compilation, view type checking/bundling, packaged
editor-hook resolution, 4 editor-hook regressions, 51 builder regressions, and
13 DTS compatibility tests. All 12 DTS entries generated successfully; the only
snapshot change adds Web Mobile's upload fields and its UploadEnv type.
