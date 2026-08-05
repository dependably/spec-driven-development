FROM python:3.12-slim

WORKDIR /app
COPY query-api/requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY common/ common/
COPY query-api/server.py .

EXPOSE 8080
CMD ["python", "server.py"]
