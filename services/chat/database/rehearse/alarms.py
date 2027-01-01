"""Takes the heartbeats and the alarms: /alarms/<who> has one line for each."""
import time
from http.server import BaseHTTPRequestHandler, HTTPServer


class Taker(BaseHTTPRequestHandler):
    def do_GET(self):
        said = self.rfile.read(int(self.headers.get("content-length") or 0)).decode().replace("\n", "; ")
        _, who, *kind = self.path.split("/")
        with open(f"/alarms/{who}", "a") as file:
            file.write(f"{time.time():.0f} {'ALARM' if kind else 'well'} {said}\n")
        self.send_response(200)
        self.end_headers()

    do_POST = do_GET

    def log_message(self, *_):
        pass


HTTPServer(("", 8000), Taker).serve_forever()
