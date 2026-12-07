# Garage (the local S3 store) reading its keys from secret files.
# Garage reads its RPC secret and admin token from files itself (*_FILE below, in
# compose.yaml), but the default S3 key only from environment variables, and its own
# image has no shell. So: the same static binary on a tiny Alpine, which exports the
# two values from the secret files and starts Garage. Nothing is written anywhere.
FROM dxflrs/garage:v2.6.0@sha256:4b5a318fc9fe2fbec5d3af590eeafe05d83492e6411266fa0b9e215c20264013 AS garage

FROM alpine:3.22@sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f
COPY --from=garage /garage /garage
ENTRYPOINT ["/bin/sh", "-c", "GARAGE_DEFAULT_ACCESS_KEY=\"$(cat /run/secrets/s3_key_id)\" GARAGE_DEFAULT_SECRET_KEY=\"$(cat /run/secrets/s3_secret)\" exec /garage \"$@\"", "garage"]
CMD ["server", "--single-node", "--default-bucket"]
