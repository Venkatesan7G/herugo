# Grafana with the VictoriaLogs plugin built in, so it needs no internet at runtime.
# Datasources and the Herugo dashboard are provisioned from files: nothing to click.
FROM grafana/grafana:13.2.7@sha256:9fd7619deb8923fc422f2183c3f82fc8dc2f668fd2b54b087336f597cfd92b0d

ENV GF_PATHS_PLUGINS=/usr/share/grafana/plugins-herugo
USER root
RUN grafana cli --pluginsDir "$GF_PATHS_PLUGINS" plugins install victoriametrics-logs-datasource 0.34.0
USER 472

COPY provisioning /etc/grafana/provisioning
COPY dashboards /etc/grafana/dashboards
