# Third-party notices

## Google Workspace CLI skills

The 44 skills in `skills/gws-*` come from [googleworkspace/cli](https://github.com/googleworkspace/cli) v0.22.5, under the Apache License 2.0. The full license is in [licenses/googleworkspace-cli-LICENSE.txt](licenses/googleworkspace-cli-LICENSE.txt).

They were changed from the originals: `gws generate-skills` regenerated them on this plugin's side, so their API method lists can be newer, and `scripts/refresh-gws-skills.mjs` added `user-invocable: false` to each one, which hides it from the `/` menu.
