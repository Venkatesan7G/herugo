# Grafana with the VictoriaLogs plugin built in, so it needs no internet at runtime.
# Datasources and the Herugo dashboard are provisioned from files: nothing to click.
FROM grafana/grafana:13.3.2@sha256:81556409ba48b2b922e0adb69a2511337d8ba7578f11962eefa6149a2d815101

ENV GF_PATHS_PLUGINS=/usr/share/grafana/plugins-herugo
USER root
RUN grafana cli --pluginsDir "$GF_PATHS_PLUGINS" plugins install victoriametrics-logs-datasource 0.34.0
USER 472

COPY provisioning /etc/grafana/provisioning
COPY dashboards /etc/grafana/dashboards
