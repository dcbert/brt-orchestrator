# The runner image with the toolchains of the gates.json templates whose setup downloads, and the dev
# dependencies of this repo. Built by scripts/template-tests.sh, which passes BASE. x86_64 only.
ARG BASE
FROM ${BASE} AS tools
USER root
ARG JDK_VERSION=17.0.21.1
ARG JDK_BUILD=2
ARG JDK_SHA256=0b0ac5eab6db6abaec68c9913bcddb31321e5da411c45073d520d9c125e6f7b4
ARG MAVEN_VERSION=3.9.9
ARG MAVEN_SHA512=a555254d6b53d267965a3404ecb14e53c3827c09c3b94b5678835887ab404556bfaf78dcfe03ba76fa2508649dca8531c74bca4d5846513522404d48e8c4ac8b
ARG GRADLE_VERSION=8.11.1
ARG GRADLE_SHA256=f397b287023acdba1e9f6fc5ea72d22dd63669d59ed4a289a29b1a76eee151c6
RUN apt-get update && apt-get install -y --no-install-recommends unzip \
    && rm -rf /var/lib/apt/lists/*
RUN mkdir -p /opt/tools /tmp/dl \
    && cd /tmp/dl \
    && curl -fsSL -o jdk.tar.gz "https://github.com/adoptium/temurin17-binaries/releases/download/jdk-${JDK_VERSION}%2B${JDK_BUILD}/OpenJDK17U-jdk_x64_linux_hotspot_${JDK_VERSION}_${JDK_BUILD}.tar.gz" \
    && echo "${JDK_SHA256}  jdk.tar.gz" | sha256sum -c - \
    && curl -fsSL -o maven.tar.gz "https://archive.apache.org/dist/maven/maven-3/${MAVEN_VERSION}/binaries/apache-maven-${MAVEN_VERSION}-bin.tar.gz" \
    && echo "${MAVEN_SHA512}  maven.tar.gz" | sha512sum -c - \
    && curl -fsSL -o gradle.zip "https://services.gradle.org/distributions/gradle-${GRADLE_VERSION}-bin.zip" \
    && echo "${GRADLE_SHA256}  gradle.zip" | sha256sum -c - \
    && tar -xzf jdk.tar.gz -C /opt/tools && mv "/opt/tools/jdk-${JDK_VERSION}+${JDK_BUILD}" /opt/tools/jdk \
    && tar -xzf maven.tar.gz -C /opt/tools && mv "/opt/tools/apache-maven-${MAVEN_VERSION}" /opt/tools/maven \
    && unzip -q gradle.zip -d /opt/tools && mv "/opt/tools/gradle-${GRADLE_VERSION}" /opt/tools/gradle \
    && rm -rf /tmp/dl

FROM ${BASE}
USER root
COPY --from=tools /opt/tools /opt/tools
RUN ln -s /opt/tools/jdk/bin/java /opt/tools/jdk/bin/javac /opt/tools/maven/bin/mvn /opt/tools/gradle/bin/gradle /usr/local/bin/
WORKDIR /opt/template-tests
COPY package.json package-lock.json ./
COPY packages/protocol/package.json packages/protocol/
COPY packages/runner/package.json packages/runner/
COPY packages/server/package.json packages/server/
COPY packages/testkit/package.json packages/testkit/
COPY packages/web/package.json packages/web/
RUN npm ci --include=dev --no-audit --no-fund
# The sources are unpacked here at each run, as brt.
RUN mkdir -p node_modules/.vitest-cache && chown brt:brt node_modules/.vitest-cache . packages packages/*
USER brt
