#!/bin/sh
# Runs a build command. If the optional "ca_cert" build secret is present (for building behind a
# TLS-inspecting proxy), Node, curl and apt trust that CA bundle and apt uses HTTPS mirrors.
# Without the secret this just runs the command.
CA=/tmp/build-ca.pem
if [ -f /run/secrets/ca_cert ]; then
  # A readable copy: apt downloads as the unprivileged _apt user, which can't read the secret mount.
  cp /run/secrets/ca_cert "$CA" && chmod 0644 "$CA"
  export NODE_EXTRA_CA_CERTS="$CA" SSL_CERT_FILE="$CA"
  sed -i 's#http://deb.debian.org#https://deb.debian.org#g' /etc/apt/sources.list.d/debian.sources 2>/dev/null || true
  echo "Acquire::https::CaInfo \"$CA\";" > /etc/apt/apt.conf.d/99build-ca
fi
"$@"
status=$?
rm -f /etc/apt/apt.conf.d/99build-ca "$CA"
exit $status
