"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const express_1 = require("express");
const auth_1 = require("../middleware/auth");
const documentsController_1 = require("../controller/documentsController");
const multer_1 = __importDefault(require("multer"));
const path_1 = __importDefault(require("path"));
const fs_1 = __importDefault(require("fs"));
const router = (0, express_1.Router)();
const storage = multer_1.default.diskStorage({
    destination: function (req, file, cb) {
        const uploadPath = path_1.default.join(process.cwd(), "uploads");
        if (!fs_1.default.existsSync(uploadPath)) {
            fs_1.default.mkdirSync(uploadPath, { recursive: true });
        }
        cb(null, uploadPath);
    },
    filename: function (req, file, cb) {
        const uniqueName = Date.now() + "-" + Math.round(Math.random() * 1e9);
        cb(null, uniqueName + path_1.default.extname(file.originalname));
    },
});
const upload = (0, multer_1.default)({
    storage,
    fileFilter: (req, file, cb) => {
        const allowed = [
            "application/pdf",
            "application/msword",
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        ];
        if (allowed.includes(file.mimetype))
            cb(null, true);
        else
            cb(new Error("Only PDF/DOC/DOCX allowed"));
    },
});
router.get("/", auth_1.authenticate, documentsController_1.fetchDocs);
router.get("/download/:id", auth_1.authenticate, documentsController_1.downloadDoc);
router.post("/", auth_1.authenticate, auth_1.hrAndAdmin, upload.single("file"), documentsController_1.addDocs);
router.delete("/:id", auth_1.authenticate, auth_1.hrAndAdmin, documentsController_1.deleteDocs);
exports.default = router;
