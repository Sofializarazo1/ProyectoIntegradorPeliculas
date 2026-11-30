#!/usr/bin/env bash
set -euo pipefail
export MSYS_NO_PATHCONV=1

failures=0

pass() {
  printf '✔ %s\n' "$1"
}

fail() {
  printf '✘ %s\n' "$1"
  failures=$((failures + 1))
}

frontend_networks=$(docker inspect --format '{{range $name, $network := .NetworkSettings.Networks}}{{$name}} {{end}}' dcic-flix26-frontend)
backend_networks=$(docker inspect --format '{{range $name, $network := .NetworkSettings.Networks}}{{$name}} {{end}}' dcic-flix26-backend-api)

if [[ "$frontend_networks" == *frontend-net* && "$frontend_networks" != *backend-net* ]]; then
  pass "Frontend belongs only to frontend-net"
else
  fail "Frontend is not isolated to frontend-net: $frontend_networks"
fi

if [[ "$backend_networks" == *frontend-net* && "$backend_networks" == *backend-net* ]]; then
  pass "API Gateway connects frontend-net and backend-net"
else
  fail "API Gateway network membership is incorrect: $backend_networks"
fi

mongo_ip=$(docker inspect --format '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' dcic-flix26-mongodb)
rabbit_ip=$(docker inspect --format '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' dcic-flix26-rabbitmq)
recommendation_ip=$(docker inspect --format '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' dcic-flix26-recommendation-service)

probe=$(docker exec dcic-flix26-frontend node /app/scripts/network-probe.js "$mongo_ip" "$rabbit_ip" "$recommendation_ip")
printf '%s\n' "$probe"

if grep -q '^DNS mongodb: BLOCKED$' <<<"$probe" && grep -q '^TCP mongodb:27017 by IP: BLOCKED$' <<<"$probe"; then
  pass "Frontend cannot resolve or connect to MongoDB"
else
  fail "Frontend has MongoDB DNS or TCP access"
fi

if grep -q '^DNS rabbitmq: BLOCKED$' <<<"$probe" && grep -q '^TCP rabbitmq:5672 by IP: BLOCKED$' <<<"$probe" && grep -q '^TCP rabbitmq:15672 by IP: BLOCKED$' <<<"$probe"; then
  pass "Frontend cannot resolve or connect to RabbitMQ ports 5672/15672"
else
  fail "Frontend has RabbitMQ DNS or TCP access on 5672/15672"
fi

if grep -q '^DNS recommendation-service: BLOCKED$' <<<"$probe" && grep -q '^TCP recommendation-service:3100 by IP: BLOCKED$' <<<"$probe"; then
  pass "Frontend cannot resolve or connect to recommendation service"
else
  fail "Frontend has recommendation service DNS or TCP access"
fi

if grep -q '^Gateway: REACHABLE$' <<<"$probe"; then
  pass "Frontend can reach the API Gateway"
else
  fail "Frontend cannot reach the API Gateway"
fi

mongo_ports=$(docker inspect --format '{{json .HostConfig.PortBindings}}' dcic-flix26-mongodb)
if [[ "$mongo_ports" == "null" || "$mongo_ports" == "{}" ]]; then
  pass "MongoDB has no host-published ports"
else
  fail "MongoDB exposes host ports: $mongo_ports"
fi

if (( failures > 0 )); then
  printf 'Network isolation failed: %s check(s).\n' "$failures"
  exit 1
fi

printf 'Network isolation passed: all checks succeeded.\n'
