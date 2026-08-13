"""Tk desktop app for manual road-plane homography and width measurement."""

from __future__ import annotations

import json
import tkinter as tk
from pathlib import Path
from tkinter import filedialog, messagebox, simpledialog, ttk

import numpy as np
from PIL import Image, ImageTk

from homography import HomographyError, estimate_homography, measure_cross_section, measure_distance


class RoadWidthApp:
    def __init__(self, root: tk.Tk) -> None:
        self.root = root
        root.title("도로 평면 수동 호모그래피 측정")
        root.geometry("1280x820")

        self.image_path: Path | None = None
        self.original: Image.Image | None = None
        self.rotation_quarters = 0
        self.display: ImageTk.PhotoImage | None = None
        self.scale = 1.0
        self.offset = (0.0, 0.0)
        self.correspondences: list[dict[str, float]] = []
        self.homography: np.ndarray | None = None
        self.measure_points: list[tuple[float, float]] = []
        self.measurements: list[dict] = []
        self.boundaries: dict[str, list[tuple[float, float]]] = {"left": [], "right": []}
        self.mode = "calibration"

        self._build_ui()

    def _build_ui(self) -> None:
        toolbar = ttk.Frame(self.root, padding=6)
        toolbar.pack(fill="x")
        ttk.Button(toolbar, text="사진 열기", command=self.open_image).pack(side="left")
        ttk.Button(toolbar, text="오른쪽 90° 회전", command=self.rotate_right).pack(side="left", padx=(4, 0))
        ttk.Button(toolbar, text="프로젝트 저장", command=self.save_project).pack(side="left", padx=4)
        ttk.Button(toolbar, text="프로젝트 불러오기", command=self.load_project).pack(side="left")
        ttk.Button(toolbar, text="마지막 점 취소", command=self.undo).pack(side="left", padx=(16, 4))
        ttk.Button(toolbar, text="전체 초기화", command=self.clear_all).pack(side="left")

        self.undistorted = tk.BooleanVar(value=False)
        ttk.Checkbutton(
            toolbar,
            text="이 사진은 카메라 캘리브레이션으로 왜곡 보정됨",
            variable=self.undistorted,
        ).pack(side="right")

        body = ttk.Panedwindow(self.root, orient="horizontal")
        body.pack(fill="both", expand=True)
        left = ttk.Frame(body)
        right = ttk.Frame(body, width=365, padding=8)
        body.add(left, weight=4)
        body.add(right, weight=1)

        self.canvas = tk.Canvas(left, bg="#202124", highlightthickness=0, cursor="crosshair")
        self.canvas.pack(fill="both", expand=True)
        self.canvas.bind("<Button-1>", self.on_click)
        self.canvas.bind("<Configure>", lambda _event: self.redraw())

        ttk.Label(right, text="1. 실제 좌표 대응점", font=("TkDefaultFont", 11, "bold")).pack(anchor="w")
        ttk.Label(
            right,
            text="도로 평면에서 실제 위치(X, Y)를 알고 있는 점을 클릭합니다.\n"
                 "단위는 m이며 최소 4점, 권장 6점 이상입니다.",
            justify="left",
        ).pack(anchor="w", pady=(3, 6))
        self.mode_label = ttk.Label(right, text="현재 모드: 대응점 입력", foreground="#1666c5")
        self.mode_label.pack(anchor="w")

        table_frame = ttk.Frame(right)
        table_frame.pack(fill="both", expand=True, pady=6)
        self.point_table = ttk.Treeview(table_frame, columns=("u", "v", "x", "y"), show="headings", height=10)
        for col, title, width in (("u", "u(px)", 58), ("v", "v(px)", 58), ("x", "X(m)", 58), ("y", "Y(m)", 58)):
            self.point_table.heading(col, text=title)
            self.point_table.column(col, width=width, anchor="center")
        self.point_table.pack(fill="both", expand=True)

        ttk.Button(right, text="호모그래피 계산", command=self.compute).pack(fill="x", pady=(2, 4))
        self.quality = ttk.Label(right, text="아직 계산되지 않음", justify="left", wraplength=340)
        self.quality.pack(fill="x")

        ttk.Separator(right).pack(fill="x", pady=10)
        ttk.Label(right, text="2. 도로 폭 측정", font=("TkDefaultFont", 11, "bold")).pack(anchor="w")
        ttk.Label(
            right,
            text="좌·우 경계를 각각 2점 이상 등록한 뒤 도로 위 한 점을 클릭합니다. "
                 "좌표계는 X=도로 횡방향, Y=진행방향이어야 합니다.",
            wraplength=340,
        ).pack(anchor="w", pady=3)
        boundary_buttons = ttk.Frame(right)
        boundary_buttons.pack(fill="x", pady=2)
        ttk.Button(boundary_buttons, text="왼쪽 경계 등록", command=lambda: self.start_boundary("left")).pack(side="left", fill="x", expand=True)
        ttk.Button(boundary_buttons, text="오른쪽 경계 등록", command=lambda: self.start_boundary("right")).pack(side="left", fill="x", expand=True, padx=(4, 0))
        ttk.Button(right, text="경계 등록 완료 · 1클릭 측정", command=self.start_one_click).pack(fill="x", pady=2)
        ttk.Button(right, text="기존 2점 수동 측정", command=self.start_measurement).pack(fill="x", pady=2)
        self.result = ttk.Label(right, text="측정값 없음", font=("TkDefaultFont", 12, "bold"), wraplength=340)
        self.result.pack(fill="x", pady=4)

        ttk.Label(
            right,
            text="주의: 이 버전은 도로 경계와 장애물 접지 영역을 자동 탐지하지 않습니다. "
                 "실제 좌표 대응점과 폭 경계를 사람이 지정하는 1단계 도구입니다.",
            foreground="#8a3b12",
            wraplength=340,
            justify="left",
        ).pack(fill="x", pady=(8, 0))

    def open_image(self) -> None:
        filename = filedialog.askopenfilename(filetypes=[("Image", "*.jpg *.jpeg *.png *.bmp *.tif *.tiff")])
        if not filename:
            return
        try:
            image = Image.open(filename)
            image.load()
        except Exception as exc:
            messagebox.showerror("사진 오류", str(exc))
            return
        self.image_path = Path(filename)
        self.original = image.convert("RGB")
        self.rotation_quarters = 0
        self.clear_all(redraw=False)
        self.redraw()

    def rotate_right(self) -> None:
        """Rotate the working image and all image-coordinate annotations clockwise."""
        if self.original is None:
            messagebox.showinfo("사진 없음", "먼저 사진을 여세요.")
            return

        old_height = self.original.height

        def rotate_point(point: tuple[float, float] | list[float]) -> tuple[float, float]:
            # Continuous image coordinates under a 90-degree clockwise rotation.
            return old_height - 1.0 - float(point[1]), float(point[0])

        for point in self.correspondences:
            point["u"], point["v"] = rotate_point((point["u"], point["v"]))
        self.measure_points = [rotate_point(point) for point in self.measure_points]
        for measurement in self.measurements:
            measurement["image_points"] = [list(rotate_point(point)) for point in measurement["image_points"]]
        for side in ("left", "right"):
            self.boundaries[side] = [rotate_point(point) for point in self.boundaries[side]]

        self.original = self.original.transpose(Image.Transpose.ROTATE_270)
        self.rotation_quarters = (self.rotation_quarters + 1) % 4
        self.homography = None
        self.mode = "calibration"
        self.mode_label.config(text="현재 모드: 대응점 입력", foreground="#1666c5")
        self.quality.config(text="사진 회전 후 호모그래피를 다시 계산하세요.")
        self.refresh_table()
        self.redraw()

    def _image_xy(self, canvas_x: float, canvas_y: float) -> tuple[float, float] | None:
        if self.original is None:
            return None
        x = (canvas_x - self.offset[0]) / self.scale
        y = (canvas_y - self.offset[1]) / self.scale
        if 0 <= x < self.original.width and 0 <= y < self.original.height:
            return x, y
        return None

    def _canvas_xy(self, x: float, y: float) -> tuple[float, float]:
        return x * self.scale + self.offset[0], y * self.scale + self.offset[1]

    def on_click(self, event) -> None:
        point = self._image_xy(event.x, event.y)
        if point is None:
            return
        if self.mode == "calibration":
            x = simpledialog.askfloat("실제 X 좌표", "이 점의 도로 평면 X 좌표(m):", parent=self.root)
            if x is None:
                return
            y = simpledialog.askfloat("실제 Y 좌표", "이 점의 도로 평면 Y 좌표(m):", parent=self.root)
            if y is None:
                return
            self.correspondences.append({"u": point[0], "v": point[1], "x": x, "y": y})
            self.homography = None
            self.refresh_table()
        elif self.mode == "measurement":
            self.measure_points.append(point)
            if len(self.measure_points) == 2:
                self.finish_measurement()
        elif self.mode in ("boundary_left", "boundary_right"):
            side = "left" if self.mode == "boundary_left" else "right"
            self.boundaries[side].append(point)
            self.mode_label.config(text=f"현재 모드: {'왼쪽' if side == 'left' else '오른쪽'} 경계 등록 ({len(self.boundaries[side])}점)")
        elif self.mode == "one_click":
            self.finish_one_click(point)
        self.redraw()

    def compute(self) -> None:
        if not self.undistorted.get():
            messagebox.showerror(
                "왜곡 보정 필요",
                "렌즈 왜곡 보정을 호모그래피보다 먼저 적용해야 합니다.\n"
                "보정된 사진을 연 뒤 확인란을 선택하세요.",
            )
            return
        try:
            result = estimate_homography(
                [(p["u"], p["v"]) for p in self.correspondences],
                [(p["x"], p["y"]) for p in self.correspondences],
            )
        except HomographyError as exc:
            messagebox.showerror("계산 불가", str(exc))
            return
        self.homography = result.matrix
        warning = ""
        if result.point_count == 4:
            warning = "\n주의: 4점 잔차는 검증값이 아닙니다. 6점 이상과 독립 검증점을 권장합니다."
        self.quality.config(
            text=f"대응점 {result.point_count}개\n"
                 f"보정점 RMSE: {result.rmse_m:.4f} m\n"
                 f"보정점 최대 오차: {result.max_error_m:.4f} m\n"
                 f"DLT 조건수: {result.condition_number:.2e}{warning}"
        )
        self.mode = "measurement"
        self.mode_label.config(text="현재 모드: 폭 측정", foreground="#12823b")
        self.redraw()

    def start_boundary(self, side: str) -> None:
        if self.homography is None:
            messagebox.showinfo("먼저 보정", "대응점으로 호모그래피를 먼저 계산하세요.")
            return
        self.mode = f"boundary_{side}"
        self.boundaries[side].clear()
        name = "왼쪽" if side == "left" else "오른쪽"
        self.mode_label.config(text=f"현재 모드: {name} 경계 등록 (0점)", foreground="#b05a00")
        self.redraw()

    def start_one_click(self) -> None:
        if self.homography is None:
            messagebox.showinfo("먼저 보정", "대응점으로 호모그래피를 먼저 계산하세요.")
            return
        if any(len(self.boundaries[side]) < 2 for side in ("left", "right")):
            messagebox.showinfo("경계점 부족", "왼쪽과 오른쪽 경계를 각각 2점 이상 등록하세요.")
            return
        self.mode = "one_click"
        self.mode_label.config(text="현재 모드: 도로 위 한 점을 클릭하세요", foreground="#12823b")
        self.redraw()

    def finish_one_click(self, clicked_point: tuple[float, float]) -> None:
        assert self.homography is not None
        try:
            section = measure_cross_section(
                self.homography,
                self.boundaries["left"],
                self.boundaries["right"],
                clicked_point,
            )
        except HomographyError as exc:
            messagebox.showerror("1클릭 측정 불가", str(exc))
            return
        self.measurements.append({
            "method": "one_click_boundary_intersection",
            "clicked_image_point": list(clicked_point),
            "image_points": section.image_points.tolist(),
            "world_points": section.world_points.tolist(),
            "width_m": section.width_m,
            "section_y_m": section.y_m,
        })
        self.result.config(
            text=f"최근 폭: {section.width_m:.3f} m\n"
                 f"단면 {len(self.measurements)}개 중 최소: "
                 f"{min(m['width_m'] for m in self.measurements):.3f} m"
        )

    def start_measurement(self) -> None:
        if self.homography is None:
            messagebox.showinfo("먼저 보정", "대응점으로 호모그래피를 먼저 계산하세요.")
            return
        self.mode = "measurement"
        self.measure_points.clear()
        self.mode_label.config(text="현재 모드: 폭 측정", foreground="#12823b")
        self.redraw()

    def finish_measurement(self) -> None:
        assert self.homography is not None
        try:
            distance, world = measure_distance(self.homography, *self.measure_points)
        except HomographyError as exc:
            messagebox.showerror("측정 오류", str(exc))
            self.measure_points.clear()
            return
        record = {
            "image_points": [list(p) for p in self.measure_points],
            "world_points": world.tolist(),
            "width_m": distance,
        }
        self.measurements.append(record)
        self.result.config(
            text=f"최근 폭: {distance:.3f} m\n"
                 f"단면 {len(self.measurements)}개 중 최소: "
                 f"{min(m['width_m'] for m in self.measurements):.3f} m"
        )
        self.measure_points.clear()

    def undo(self) -> None:
        if self.mode in ("boundary_left", "boundary_right"):
            side = "left" if self.mode == "boundary_left" else "right"
            if self.boundaries[side]:
                self.boundaries[side].pop()
                self.mode_label.config(text=f"현재 모드: {'왼쪽' if side == 'left' else '오른쪽'} 경계 등록 ({len(self.boundaries[side])}점)")
        elif self.mode == "measurement" and self.measure_points:
            self.measure_points.pop()
        elif self.mode in ("measurement", "one_click") and self.measurements:
            self.measurements.pop()
            if self.measurements:
                self.result.config(text=f"단면 {len(self.measurements)}개 중 최소: {min(m['width_m'] for m in self.measurements):.3f} m")
            else:
                self.result.config(text="측정값 없음")
        elif self.correspondences:
            self.correspondences.pop()
            self.homography = None
            self.refresh_table()
        self.redraw()

    def clear_all(self, redraw: bool = True) -> None:
        self.correspondences.clear()
        self.measure_points.clear()
        self.measurements.clear()
        self.boundaries = {"left": [], "right": []}
        self.homography = None
        self.mode = "calibration"
        self.mode_label.config(text="현재 모드: 대응점 입력", foreground="#1666c5")
        self.quality.config(text="아직 계산되지 않음")
        self.result.config(text="측정값 없음")
        self.refresh_table()
        if redraw:
            self.redraw()

    def refresh_table(self) -> None:
        self.point_table.delete(*self.point_table.get_children())
        for p in self.correspondences:
            self.point_table.insert("", "end", values=tuple(f"{p[key]:.2f}" for key in ("u", "v", "x", "y")))

    def redraw(self) -> None:
        self.canvas.delete("all")
        if self.original is None:
            self.canvas.create_text(400, 300, text="사진 열기를 눌러 시작하세요", fill="white", font=("TkDefaultFont", 16))
            return
        cw, ch = max(1, self.canvas.winfo_width()), max(1, self.canvas.winfo_height())
        self.scale = min(cw / self.original.width, ch / self.original.height)
        shown_size = (max(1, round(self.original.width * self.scale)), max(1, round(self.original.height * self.scale)))
        shown = self.original.resize(shown_size, Image.Resampling.LANCZOS)
        self.display = ImageTk.PhotoImage(shown)
        self.offset = ((cw - shown_size[0]) / 2, (ch - shown_size[1]) / 2)
        self.canvas.create_image(*self.offset, image=self.display, anchor="nw")

        for index, p in enumerate(self.correspondences, 1):
            x, y = self._canvas_xy(p["u"], p["v"])
            self.canvas.create_oval(x - 5, y - 5, x + 5, y + 5, fill="#ffcc00", outline="black", width=1)
            self.canvas.create_text(x + 9, y - 9, text=str(index), fill="#ffef8a", anchor="sw", font=("TkDefaultFont", 10, "bold"))
        for side, color in (("left", "#22a7ff"), ("right", "#ff6b6b")):
            canvas_points = [self._canvas_xy(*point) for point in self.boundaries[side]]
            if len(canvas_points) >= 2:
                self.canvas.create_line(*(coordinate for point in canvas_points for coordinate in point), fill=color, width=3)
            for x, y in canvas_points:
                self.canvas.create_oval(x - 4, y - 4, x + 4, y + 4, fill=color, outline="white")
        for measurement in self.measurements:
            a, b = [self._canvas_xy(*p) for p in measurement["image_points"]]
            self.canvas.create_line(*a, *b, fill="#35e06f", width=3)
            mid = ((a[0] + b[0]) / 2, (a[1] + b[1]) / 2)
            self.canvas.create_text(*mid, text=f"{measurement['width_m']:.2f} m", fill="white", font=("TkDefaultFont", 11, "bold"))
        for p in self.measure_points:
            x, y = self._canvas_xy(*p)
            self.canvas.create_oval(x - 5, y - 5, x + 5, y + 5, fill="#35e06f", outline="black")

    def save_project(self) -> None:
        if self.image_path is None:
            messagebox.showinfo("저장할 내용 없음", "먼저 사진을 여세요.")
            return
        filename = filedialog.asksaveasfilename(defaultextension=".json", filetypes=[("JSON", "*.json")])
        if not filename:
            return
        payload = {
            "version": 1,
            "image_path": str(self.image_path.resolve()),
            "rotation_quarters_clockwise": self.rotation_quarters,
            "lens_undistorted_confirmed": self.undistorted.get(),
            "correspondences": self.correspondences,
            "homography_image_to_world": self.homography.tolist() if self.homography is not None else None,
            "measurements": self.measurements,
            "road_boundaries_image": self.boundaries,
        }
        Path(filename).write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")

    def load_project(self) -> None:
        filename = filedialog.askopenfilename(filetypes=[("JSON", "*.json")])
        if not filename:
            return
        try:
            payload = json.loads(Path(filename).read_text(encoding="utf-8"))
            image_path = Path(payload["image_path"])
            image = Image.open(image_path)
            image.load()
            rotation_quarters = int(payload.get("rotation_quarters_clockwise", 0)) % 4
            for _ in range(rotation_quarters):
                image = image.transpose(Image.Transpose.ROTATE_270)
            self.image_path = image_path
            self.original = image.convert("RGB")
            self.rotation_quarters = rotation_quarters
            self.correspondences = payload.get("correspondences", [])
            self.measurements = payload.get("measurements", [])
            loaded_boundaries = payload.get("road_boundaries_image", {"left": [], "right": []})
            self.boundaries = {
                "left": [tuple(point) for point in loaded_boundaries.get("left", [])],
                "right": [tuple(point) for point in loaded_boundaries.get("right", [])],
            }
            matrix = payload.get("homography_image_to_world")
            self.homography = np.asarray(matrix, dtype=float) if matrix is not None else None
            self.undistorted.set(bool(payload.get("lens_undistorted_confirmed", False)))
            self.mode = "measurement" if self.homography is not None else "calibration"
            if self.homography is not None:
                self.mode_label.config(text="현재 모드: 폭 측정", foreground="#12823b")
                self.quality.config(text="저장된 호모그래피를 불러옴")
            else:
                self.mode_label.config(text="현재 모드: 대응점 입력", foreground="#1666c5")
                self.quality.config(text="아직 계산되지 않음")
            self.refresh_table()
            self.redraw()
            if self.measurements:
                self.result.config(text=f"단면 {len(self.measurements)}개 중 최소: {min(m['width_m'] for m in self.measurements):.3f} m")
        except Exception as exc:
            messagebox.showerror("불러오기 오류", str(exc))


def main() -> None:
    root = tk.Tk()
    RoadWidthApp(root)
    root.mainloop()


if __name__ == "__main__":
    main()
