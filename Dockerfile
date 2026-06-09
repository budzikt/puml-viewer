FROM eclipse-temurin:17-jre-alpine

RUN apk add --no-cache graphviz nodejs wget

RUN wget -q -O /opt/plantuml.jar \
    https://github.com/plantuml/plantuml/releases/latest/download/plantuml.jar

WORKDIR /diagrams

COPY server.js /opt/server.js

EXPOSE 8080

CMD ["node", "/opt/server.js"]
