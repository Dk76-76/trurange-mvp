import modal

image = (
    modal.Image.debian_slim(python_version="3.11")
    .pip_install(
        "fastapi",
        "uvicorn",
        "pandas",
        "scikit-learn",
        "joblib",
        "requests",
        "pydantic",
    )
    .add_local_dir("backend", remote_path="/root/backend")
    .add_local_dir("dataset", remote_path="/root/dataset")
)

app = modal.App("trurange-api", image=image)


@app.function(secrets=[modal.Secret.from_name("trurange-secrets")])
@modal.asgi_app()
def fastapi_app():
    from backend.main import app as web_app
    return web_app