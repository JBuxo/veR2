# @ver2/tf-backend

A [Terraform / OpenTofu `http` backend](https://developer.hashicorp.com/terraform/language/backend/http) that stores state in Cloudflare R2 through [veR2](../README.md). Every state write becomes an immutable version you can list and restore, and Terraform never holds your bucket credentials.

> **Status: pre-alpha.** Spec: `docs/superpowers/specs/2026-12-18-ver2-tf-backend.md`.

## Run it

```bash
npm i -g @ver2/tf-backend

export R2_ACCOUNT_ID=… R2_BUCKET=… R2_ACCESS_KEY_ID=… R2_SECRET_ACCESS_KEY=…
export TF_BACKEND_USER=ci TF_BACKEND_PASSWORD='a long random password'
ver2-tf-backend            # listens on 127.0.0.1:8080
```

Put TLS in front of it (reverse proxy) for anything beyond loopback. The service refuses to start without `TF_BACKEND_USER` and `TF_BACKEND_PASSWORD`.

| Variable | Meaning |
|---|---|
| `R2_ACCOUNT_ID` (or `R2_ENDPOINT`), `R2_BUCKET`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` | Bucket credentials, held only by this service |
| `TF_BACKEND_USER`, `TF_BACKEND_PASSWORD` | What Terraform must present |
| `TF_BACKEND_PREFIX` | Key prefix for states. Default `tfstate/` |
| `VER2_NAMESPACE` | veR2's reserved prefix. Default `.ver2` |
| `HOST`, `PORT` | Listen address. Default `127.0.0.1:8080` |

## Use it from Terraform

```hcl
terraform {
  backend "http" {
    address        = "https://tf.example.com/states/prod"
    lock_address   = "https://tf.example.com/states/prod/lock"
    unlock_address = "https://tf.example.com/states/prod/lock"
    lock_method    = "LOCK"
    unlock_method  = "UNLOCK"
    # username / password: set TF_HTTP_USERNAME and TF_HTTP_PASSWORD
  }
}
```

One `address` is one state (the `http` backend has no workspaces). A state named `prod` is stored at `<prefix>prod`, for example `tfstate/prod`. A state cannot be named `lock`.

## History and restore

State is a normal veR2 key, so the CLI works on it with the **same bucket credentials the service uses** (run it where those credentials live, not from CI):

```bash
ver2 versions tfstate/prod
ver2 restore tfstate/prod <versionId>
```

## Limitations

- Terraform/OpenTofu only. Other S3 clients still bypass veR2.
- No lock expiry: a crashed run needs `terraform force-unlock <id>`.
- One credential set can reach every state under the prefix.
- History is unbounded until retention lands ([#4](https://github.com/JBuxo/veR2/issues/4)). State is plain text in R2 until opt-in encryption lands ([#5](https://github.com/JBuxo/veR2/issues/5)).
- A direct `DeleteObject` by anyone holding R2 credentials still destroys history. Give Terraform and CI no bucket credentials at all.
