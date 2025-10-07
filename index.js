const express = require('express');
const cors = require('cors');
const multer = require('multer');
const pdf = require('pdf-parse');
const { createClient } = require('@supabase/supabase-js');
const { CohereClient } = require('cohere-ai');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
require('dotenv').config();

// --- INITIALIZE ---
const app = express();
const PORT = 5000;
const cohere = new CohereClient({ token: process.env.COHERE_API_KEY });
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
const upload = multer({ storage: multer.memoryStorage() });

// --- MIDDLEWARE ---
app.use(cors());
app.use(express.json());

// Authentication Middleware
const authenticateToken = (req, res, next) => {
    const authHeader = req.headers['authorization'];
    const token = authHeader && authHeader.split(' ')[1];
    if (token == null) return res.sendStatus(401);

    jwt.verify(token, process.env.JWT_SECRET, (err, user) => {
        if (err) return res.sendStatus(403);
        req.user = user;
        next();
    });
};

// --- AUTHENTICATION ENDPOINTS ---
app.post('/api/signup', async (req, res) => {
    const { email, password } = req.body;
    if (!email || !password) {
        return res.status(400).json({ error: 'Email and password are required.' });
    }
    try {
        const salt = await bcrypt.genSalt(10);
        const password_hash = await bcrypt.hash(password, salt);

        const { data, error } = await supabase
            .from('users')
            .insert([{ email, password_hash }])
            .select();

        if (error) {
            if (error.code === '23505') return res.status(400).json({ error: 'User with this email already exists.' });
            throw error;
        }
        
        const newUser = data[0];
        const token = jwt.sign({ id: newUser.id, email: newUser.email }, process.env.JWT_SECRET, { expiresIn: '8h' });
        res.status(201).json({ token, user: { id: newUser.id, email: newUser.email } });

    } catch (error) {
        console.error("Signup Error:", error);
        res.status(500).json({ error: 'Server error during signup.' });
    }
});

app.post('/api/login', async (req, res) => {
    const { email, password } = req.body;
    try {
        const { data: user, error } = await supabase
            .from('users')
            .select('*')
            .eq('email', email)
            .single();

        if (error || !user) {
            return res.status(400).json({ error: 'Invalid email or password.' });
        }

        const validPassword = await bcrypt.compare(password, user.password_hash);
        if (!validPassword) {
            return res.status(400).json({ error: 'Invalid email or password.' });
        }

        const token = jwt.sign({ id: user.id, email: user.email }, process.env.JWT_SECRET, { expiresIn: '8h' });
        res.status(200).json({ token, user: { id: user.id, email: user.email } });

    } catch (error) {
        console.error("Login Error:", error);
        res.status(500).json({ error: 'Server error during login.' });
    }
});


// --- CORE API ENDPOINTS (PROTECTED) ---

// UPLOAD
app.post('/api/upload', authenticateToken, upload.single('resume'), async (req, res) => {
    if (!req.file) {
        return res.status(400).json({ error: 'No file uploaded.' });
    }
    try {
        const fileBuffer = req.file.buffer;
        const hash = crypto.createHash('sha256').update(fileBuffer).digest('hex');
        const data = await pdf(fileBuffer);
        const resumeText = data.text;

        const embedResponse = await cohere.embed({ texts: [resumeText], model: 'embed-english-v3.0', input_type: 'search_document' });
        
        const { error } = await supabase.from('resumes').insert({
            filename: req.file.originalname,
            content: resumeText,
            embedding: embedResponse.embeddings[0],
            content_hash: hash,
            user_id: req.user.id
        });

        if (error) throw error;
        res.status(200).json({ message: 'Resume uploaded and processed successfully.' });
    } catch (error) {
        if (error.code === '23505') {
            return res.status(409).json({ error: 'This exact resume has already been uploaded.' });
        }
        console.error('Upload Error:', error);
        res.status(500).json({ error: 'Failed to process resume.' });
    }
});

// Helper function to enhance results
const enhanceResults = async (matches, query) => {
    return Promise.all(
        matches.map(async (match) => {
            const chatResponse = await cohere.chat({
                message: `Based on this search query: "${query}", briefly summarize in one or two sentences why this resume content is a good match: "${match.content.substring(0, 2000)}"`
            });
            const snippet = chatResponse.text;
            const SKILL_LIST = ["javascript", "python", "react", "nodejs", "expressjs", "mongodb", "django", "mysql", "nextjs", "java", "c\\+\\+", "git", "github", "aws", "docker"];
            const foundSkills = SKILL_LIST.filter(skill => new RegExp(`\\b${skill}\\b`, 'i').test(match.content));
            const displaySkills = foundSkills.map(skill => skill.replace(/\\/g, ''));
            return { ...match, snippet, skills: displaySkills };
        })
    );
};

// KEYWORD SEARCH
app.post('/api/search', authenticateToken, async (req, res) => {
    const { query } = req.body;
    if (!query) {
        return res.status(400).json({ error: 'Search query is required.' });
    }
    try {
        const embedResponse = await cohere.embed({ texts: [query], model: 'embed-english-v3.0', input_type: 'search_query' });

        const { data: matches, error: rpcError } = await supabase.rpc('match_user_resumes', {
            query_embedding: embedResponse.embeddings[0],
            user_id_input: req.user.id,
            match_threshold: 0.3,
            match_count: 5,
        });

        if (rpcError) throw rpcError;

        const enhanced = await enhanceResults(matches, query);
        res.status(200).json(enhanced);
    } catch (error) {
        console.error('Search Error:', error);
        res.status(500).json({ error: 'Failed to search resumes.' });
    }
});


// START SERVER
app.listen(PORT, () => {
    console.log(`Server is running on http://localhost:${PORT}`);
});

