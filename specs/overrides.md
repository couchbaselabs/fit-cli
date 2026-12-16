This doc covers useful CLI overrides.
This is a human-written doc.  Targeted, specific, reviewed LLM edits are permitted; but keep this doc concise and accurate.

Most versions are controlled by environments.json5 and they can all be overridden with --env-override.  See examples below.

# cbdinocluster version
Use a cbdino PR:
```
fit run preset op-capella-sit-lite --override setup.cbdinocluster.source.git.pr=456
```

Use a released version:
```
fit run preset op-capella-sit-lite --env-override defaults.cbdinoclusterVersion=v0.0.121
```

# Server version
(Nb the lite presets may be using clusterVersion or nextClusterVersion depending on where we are in server release cycle)
```
fit run preset op-onprem-func-lite --performer java-fit-performer:main --env-override defaults.clusterVersion=7.6-stable --env-override defaults.nextClusterVersion=7.6-stable
```

# Older performer images in FIT/PERF
Run a .NET image built before its `performerVer` went to 2:
```
fit run preset op-onprem-perf-lite --performer dotnet-fit-performer:3.10.2 --env-override perf.performerVer=1
```
The preset records the current `performerVer` of the SDK, so without the override the results of the older performer land among results they do not compare with.

# transactions-fit-performer
Use a Gerrit changeset:
```
fit run preset op-capella-sit-lite --performer scala-fit-performer:main --override setup.repos.transactions-fit-performer.gerritRef=refs/changes/45/249345/2
```

Use a local repo:
```
fit run preset op-capella-sit-lite --performer scala-fit-performer:main --interactive --repo-dir transactions-fit-performer=/path/to/local/tfp/checkout
```

# Cloud platform
Replace AWS with GCP in a preset:
```
fit run preset op-multi-lite \
    --override instances.0.aws=null --override instances.0.gcp={} \
    --performer java-fit-performer:main
```
Caveat: this will lead to the private endpoint testing not actually testing PE - just being regular FIT/SIT testing on GCP.