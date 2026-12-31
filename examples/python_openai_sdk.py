"""
Example: Using the official Python OpenAI SDK against OmniAgent Platform v6.0 Ω.
Install: pip install openai
"""
import os
from openai import OpenAI

client = OpenAI(
    base_url=os.getenv("OMNI_BASE_URL", "http://127.0.0.1:3880/v1"),
    api_key=os.getenv("OMNI_API_KEY", "omni-local"),  # Set an `omni_sk_...` token if external auth is enabled
)

resp = client.chat.completions.create(
    model="deepseek/deepseek-v4",
    messages=[
        {"role": "system", "content": "You are a concise software architect."},
        {"role": "user", "content": "Compare modular monolith vs microservices in 3 bullets."},
    ],
)
print(resp.choices[0].message.content)
