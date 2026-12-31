"""Project edges of a .NET repository, from `ProjectReference` items.

    python3 -I dotnet_project_edges.py <repo>

Parses each project file with Python's XML parser and prints {"modules",
"edges", "unresolved"} with repo-relative project files. MSBuild is not run, so
an Include that needs a property other than the file's own directory is listed
under "unresolved".
"""
import json
import os
import posixpath
import subprocess
import sys
import xml.etree.ElementTree as ET

repo = sys.argv[1]
listed = subprocess.run(["git", "-C", repo, "ls-files", "-z", "*.csproj", "*.fsproj", "*.vbproj"], capture_output=True, check=True).stdout
projects = sorted(f for f in listed.decode().split("\0") if f and os.path.isfile(os.path.join(repo, f)))
known = {p.lower(): p for p in projects}
edges, unresolved = set(), []
for project in projects:
    for element in ET.parse(os.path.join(repo, project)).getroot().iter():
        if element.tag.split("}")[-1] != "ProjectReference" or "Include" not in element.attrib:
            continue
        for include in filter(None, (part.strip() for part in element.attrib["Include"].split(";"))):
            path = include.replace("\\", "/").replace("$(MSBuildThisFileDirectory)", "").replace("$(MSBuildProjectDirectory)/", "")
            target = known.get(posixpath.normpath(posixpath.join(posixpath.dirname(project), path)).lower())
            if target is None:
                unresolved.append([project, include])
            elif target != project:
                edges.add((project, target))
print(json.dumps({"modules": projects, "edges": sorted(edges), "unresolved": unresolved}))
