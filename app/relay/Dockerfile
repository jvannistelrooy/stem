FROM python:3.12-slim
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY stem_relay.py lan_tls.py push.py ./
ENV STEM_DATA_DIR=/data
VOLUME /data
EXPOSE 8080
CMD ["uvicorn", "stem_relay:app", "--host", "0.0.0.0", "--port", "8080", "--proxy-headers"]
