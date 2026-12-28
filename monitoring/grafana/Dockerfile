# Grafana with the VictoriaLogs plugin built in, so it needs no internet at runtime.
# Datasources and the Herugo dashboard are provisioned from files: nothing to click.
FROM grafana/grafana:13.4.1@sha256:5733544633c2af3000acf7cb689848aaa9a87f8562d15e3f27b3f0f1341263a7

ENV GF_PATHS_PLUGINS=/usr/share/grafana/plugins-herugo
USER root
RUN grafana cli --pluginsDir "$GF_PATHS_PLUGINS" plugins install victoriametrics-logs-datasource 0.34.0
USER 472

COPY provisioning /etc/grafana/provisioning
COPY dashboards /etc/grafana/dashboards
