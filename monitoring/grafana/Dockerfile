# Grafana with the VictoriaLogs plugin built in, so it needs no internet at runtime.
# Datasources and the Herugo dashboard are provisioned from files: nothing to click.
FROM grafana/grafana:13.4.0@sha256:0dcf4655bb133fe9f477dadc16c89b28d3da234b4598221ea693c391ac0d68b2

ENV GF_PATHS_PLUGINS=/usr/share/grafana/plugins-herugo
USER root
RUN grafana cli --pluginsDir "$GF_PATHS_PLUGINS" plugins install victoriametrics-logs-datasource 0.34.0
USER 472

COPY provisioning /etc/grafana/provisioning
COPY dashboards /etc/grafana/dashboards
