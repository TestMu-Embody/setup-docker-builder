# Embody Docker Builder

A buildx builder whose cache carries over between jobs on Embody's runners, with no `cache-from` or `cache-to`.
BuildKit runs in a container with its state on the repository's builder disk, which comes back as the last job that
passed left it.

```yaml
jobs:
  image:
    runs-on: embody-2vcpu-ubuntu-2404
    steps:
      - uses: actions/checkout@v4
      - uses: testmu-embody/setup-docker-builder@v1
      - uses: docker/build-push-action@v6
        with:
          push: true
          tags: ghcr.io/acme/api:${{ github.sha }}
```

A plain `docker build` needs no action: each repository's Docker disk already keeps the default builder's cache.

## Inputs

| Input | Default | What it does |
| --- | --- | --- |
| `platforms` | the runner's own | Platforms to build for, comma-separated, for example `linux/amd64,linux/arm64` |
| `buildkit-image` | `moby/buildkit:buildx-stable-1` | The BuildKit image to run |
| `max-cache-gb` | `0` | How much build cache BuildKit keeps, in GB. `0` means 80% of the builder disk, or BuildKit's own limits on a Mac. |
| `fallback` | `true` | When BuildKit can't start, for example because its image can't be pulled: `true` warns and leaves Docker's default builder, `false` fails the step |

## Outputs

| Output | Values |
| --- | --- |
| `name` | `embody`, or `default` after a fallback. It is buildx's current builder, so `docker/build-push-action` uses it with its `builder` input left empty. |
| `cache` | `warm`, `cold`, or `none` (no builder disk, or the runner is not Embody's). On a Mac, `warm` or `cold`: whether BuildKit found any cache. |

## How it behaves

1. Asks the runner's agent for the repository's builder disk (one per job) on `~/.cache/embody-buildkit`.
2. Starts BuildKit in the container `embody-buildkitd` with that disk as its state, and garbage collection keeping the
   cache under `max-cache-gb`.
3. Creates the buildx builder `embody` on it (the `remote` driver) and makes it current.
4. After the job's steps, the post step stops BuildKit, so it closes its database before the disk is saved. A BuildKit
   that doesn't stop within 30 s is killed, and the disk is then not saved: the next job gets the last saved one.

On a Mac runner with Docker, BuildKit's state is on the repository's Docker disk instead, which is saved the same way. It
builds Linux images.

Without a builder disk, or on another runner, the builder still works; it just keeps no cache between jobs.

## Development

`node --test` runs the tests. The action has no dependencies and no build step: `index.js` and `post.js` are what run.
