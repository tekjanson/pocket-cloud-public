FROM ubuntu:22.04

ENV DEBIAN_FRONTEND=noninteractive \
    PYTHONUNBUFFERED=1 \
    GODOT_VERSION=4.3-stable \
    NVIDIA_VISIBLE_DEVICES=all \
    NVIDIA_DRIVER_CAPABILITIES=graphics,utility,compute

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    unzip \
    xvfb \
    ffmpeg \
    python3 \
    python3-pip \
    libvulkan1 \
    mesa-vulkan-drivers \
    libgl1 \
    libgl1-mesa-dri \
    libgl1-mesa-glx \
    libx11-6 \
    libxcursor1 \
    libxinerama1 \
    libxi6 \
    libxrandr2 \
    libasound2 \
    libfontconfig1 \
    fonts-dejavu-core \
 && rm -rf /var/lib/apt/lists/*

# Try Godot 4.8-stable first, fallback to 4.3-stable if glibc on Ubuntu 22.04 is too old
RUN curl -fL "https://github.com/godotengine/godot/releases/download/4.8-stable/Godot_v4.8-stable_linux.x86_64.zip" -o /tmp/godot.zip && \
    unzip -q /tmp/godot.zip -d /tmp/godot && \
    mv /tmp/godot/Godot_v*_linux.x86_64 /usr/local/bin/godot && \
    chmod +x /usr/local/bin/godot && \
    if ! /usr/local/bin/godot --version; then \
      echo "Godot 4.8 incompatible with Ubuntu 22.04 glibc; installing 4.3-stable..." && \
      rm -rf /tmp/godot /tmp/godot.zip && \
      curl -fL "https://github.com/godotengine/godot/releases/download/4.3-stable/Godot_v4.3-stable_linux.x86_64.zip" -o /tmp/godot.zip && \
      unzip -q /tmp/godot.zip -d /tmp/godot && \
      mv /tmp/godot/Godot_v*_linux.x86_64 /usr/local/bin/godot && \
      chmod +x /usr/local/bin/godot && \
      /usr/local/bin/godot --version; \
    fi && \
    rm -rf /tmp/godot /tmp/godot.zip

RUN pip3 install --no-cache-dir fastapi "uvicorn[standard]" pydantic

WORKDIR /app
COPY presets.py /app/presets.py
COPY app.py /app/app.py

EXPOSE 8882

CMD ["uvicorn", "app:app", "--host", "0.0.0.0", "--port", "8882"]
